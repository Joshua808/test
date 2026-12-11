// Tests for the Novig API client: the signer against Novig's published vectors, and the taker logic.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');

const { NovigClient, stringToSign, signString, gridFloor, toMilli, onGrid } = require('../novig/client');
const { takeLevels, planTake, resolveOutcome } = require('../novig/taker');
const vectors = require('./fixtures/novig-signing-vectors.json');

for (const v of vectors.vectors) {
  test(`signing vector ${v.id}`, () => {
    const { private_key_pkcs8_pem: priv, public_key_spki_pem: pub } = vectors.keypairs[v.keypair_id];
    const str = stringToSign(v.input);
    assert.strictEqual(str, v.string_to_sign);

    const sig = signString(str, priv);
    if (v.algorithm === 'ed25519') {
      assert.strictEqual(sig, v.signature); // Ed25519 is deterministic
    } else {
      // ECDSA is randomised: check ours and theirs both verify (DER, SHA-256).
      for (const s of [sig, v.signature]) {
        assert.ok(crypto.verify('sha256', Buffer.from(str), pub, Buffer.from(s, 'base64')), 'P-256 signature should verify');
      }
    }
  });
}

test('price grid', () => {
  assert.ok(onGrid(1) && onGrid(50) && onGrid(55) && onGrid(945) && onGrid(950) && onGrid(999));
  assert.ok(!onGrid(51) && !onGrid(667) && !onGrid(1000) && !onGrid(0));
  assert.strictEqual(gridFloor(toMilli('0.667')), 665);
  assert.strictEqual(gridFloor(toMilli('0.052')), 50);
  assert.strictEqual(gridFloor(toMilli('0.9555')), 956); // rounds 955.5 -> 956, which is on grid
  assert.strictEqual(gridFloor(1200), 999);
});

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const MARKET = {
  marketId: 'mmmmmmmm-0000-4000-8000-000000000003',
  description: 'Team A vs Team B — Moneyline',
  status: 'OPEN',
  startsTs: Date.now() + 3600e3,
  fee: { preGame: { coefficient: '0.03', makerCredit: '0' }, live: { coefficient: '0.06', makerCredit: '0' } },
  outcomes: [
    { outcomeId: A, side: 'HOME', name: 'Team A', status: 'TBD' },
    { outcomeId: B, side: 'AWAY', name: 'Team B', status: 'TBD' },
  ],
};
// Bids on B at 0.335 and 0.330 are offers to sell A at 0.665 and 0.670 (the docs' worked example).
const BOOK = {
  marketId: MARKET.marketId, seq: 7,
  orders: { [B]: [{ orderId: 'o1', price: '0.335', qty: 70 }, { orderId: 'o2', price: '0.330', qty: 40 }, { orderId: 'o3', price: '0.300', qty: 500 }], [A]: [] },
};

test('take levels and plan follow the docs example (110 @ 0.670 fills 70 @ 0.665 + 40 @ 0.670)', () => {
  const levels = takeLevels(BOOK, MARKET, A);
  assert.deepStrictEqual(levels, [{ milli: 665, qty: 70 }, { milli: 670, qty: 40 }, { milli: 700, qty: 500 }]);
  const plan = planTake(levels, 110, 670);
  assert.strictEqual(plan.filled, 110);
  assert.strictEqual(plan.worstMilli, 670);
  assert.ok(Math.abs(plan.avgMilli / 1000 - 0.66682) < 1e-5);
  assert.strictEqual(planTake(levels, 110, 660).filled, 0);
});

test('resolveOutcome by side or id, and refuses ambiguity', () => {
  assert.strictEqual(resolveOutcome(MARKET, 'home').outcomeId, A);
  assert.strictEqual(resolveOutcome(MARKET, B).outcomeId, B);
  assert.throws(() => resolveOutcome(MARKET, 'OVER'), /matches no single outcome/);
});

test('client sends correctly signed requests and never resends a POST', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    const u = new URL(url);
    const h = init.headers;
    const str = stringToSign({ timestamp: h['Novig-Timestamp'], method: init.method, path: u.pathname, query: u.search.slice(1), body: init.body || '' });
    const ok = crypto.verify(null, Buffer.from(str), publicKey, Buffer.from(h['Novig-Signature'], 'base64'));
    if (!ok) return new Response(JSON.stringify({ code: 'INVALID_SIGNATURE' }), { status: 401 });
    if (u.pathname === '/v3/orders') return new Response(JSON.stringify({ code: 'RATE_LIMIT_EXCEEDED' }), { status: 429, headers: { 'retry-after': '0' } });
    return new Response(JSON.stringify({ ok: true, query: u.search }), { status: 200 });
  };
  const client = new NovigClient({ keyId: 'k', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), fetchImpl: fakeFetch });
  assert.strictEqual(client.host, 'https://api.paper.novig.com');

  const res = await client.markets({ league: 'NFL', limit: 5 });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.query, '?league=NFL&limit=5');

  await assert.rejects(client.placeOrder({ outcomeId: A, price: '0.665', qty: 1, tif: 'IOC' }), /429 RATE_LIMIT_EXCEEDED/);
  assert.strictEqual(calls.filter(c => c.init.method === 'POST').length, 1, 'a place must not be retried');
  const sent = JSON.parse(calls.at(-1).init.body);
  assert.strictEqual(calls.at(-1).init.headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(Object.keys(sent).sort(), ['clientId', 'outcomeId', 'price', 'qty', 'tif']);
});

test('taker CLI end to end against a mock exchange', async () => {
  const { execFile } = require('child_process');
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  // Serve the mock over HTTP so the real CLI path (env, fetch, signing) runs.
  const http = require('http');
  const placed = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (!req.headers['novig-signature']) return send(401, { code: 'MISSING_SIGNATURE' });
      if (u.pathname === '/v3/time') return send(200, { ts: Date.now() });
      if (u.pathname === `/v3/catalog/markets/${MARKET.marketId}`) return send(200, MARKET);
      if (u.pathname === `/v3/catalog/markets/${MARKET.marketId}/book`) return send(200, BOOK);
      if (u.pathname === '/v3/orders' && req.method === 'POST') { placed.push(JSON.parse(body)); return send(201, { orderId: 'ord-1' }); }
      if (u.pathname === '/v3/portfolio/fills') {
        return send(200, { items: [
          { fillId: 'f1', orderId: 'ord-1', qty: 70, cost: '0.46550', fee: '0.00936', taker: true },
          { fillId: 'f2', orderId: 'ord-1', qty: 40, cost: '0.26800', fee: '0.00531', taker: true },
        ] });
      }
      send(404, { code: 'NOT_FOUND' });
    });
  });
  await new Promise(r => server.listen(0, r));
  const env = {
    ...process.env,
    NOVIG_KEY_ID: 'test-key',
    NOVIG_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    NOVIG_HOST: `http://127.0.0.1:${server.address().port}`,
  };
  const run = args => new Promise(resolve =>
    execFile('node', [path.join(__dirname, '..', 'novig', 'taker.js'), ...args], { env }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));

  try {
    const dry = await run(['take', '--market', MARKET.marketId, '--outcome', 'HOME', '--qty', '110', '--max-price', '0.67', '--dry-run']);
    assert.strictEqual(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /Book says: 110 @ avg 0\.6668/);
    assert.strictEqual(placed.length, 0);

    const real = await run(['take', '--market', MARKET.marketId, '--outcome', 'HOME', '--qty', '110', '--max-price', '0.67']);
    assert.strictEqual(real.code, 0, real.stderr);
    assert.deepStrictEqual({ ...placed[0], clientId: undefined }, { outcomeId: A, price: '0.670', qty: 110, tif: 'IOC', clientId: undefined });
    assert.match(real.stdout, /Filled 110\/110 @ avg 0\.6668/);

    const none = await run(['take', '--market', MARKET.marketId, '--outcome', 'HOME', '--qty', '10', '--max-price', '0.60']);
    assert.match(none.stdout, /No order sent/);
    assert.strictEqual(placed.length, 1);
  } finally {
    server.close();
  }
});
