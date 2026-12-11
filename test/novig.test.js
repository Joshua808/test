// Tests for the Novig API client: the signer against Novig's published vectors, and the taker logic.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');

const { NovigClient, stringToSign, signString, gridFloor, toMilli, onGrid, canonicalQuery, maxPriceMilli } = require('../novig/client');
const { takeLevels, planTake, resolveOutcome, BOOK_DEPTH } = require('../novig/taker');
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
  assert.strictEqual(gridFloor(1200), 999);
});

test('a max price is never rounded up past what the user typed', () => {
  assert.strictEqual(maxPriceMilli('0.6699'), 665);
  assert.strictEqual(maxPriceMilli('0.9555'), 955);
  assert.strictEqual(maxPriceMilli('0.67'), 670);
  assert.strictEqual(maxPriceMilli('0.665'), 665); // exact grid prices survive float error
  assert.strictEqual(maxPriceMilli('0.0009'), 0);
});

test('client accepts a KeyObject and a PEM with escaped newlines', () => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  assert.doesNotThrow(() => new NovigClient({ keyId: 'k', privateKey }));
  const escaped = privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n');
  assert.doesNotThrow(() => NovigClient.fromEnv({ NOVIG_KEY_ID: 'k', NOVIG_PRIVATE_KEY: escaped }));
});

test('a malformed % in a raw query gives a clear error', () => {
  assert.throws(() => canonicalQuery('q=100%'), /malformed percent-escape.*%25/);
});

test('syncClock recovers when the local clock is too far off for /v3/time to accept', async () => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const serverNow = () => Date.now() + 120000; // server is 2 minutes ahead of us
  const fakeFetch = async (url, init) => {
    const ts = Number(init.headers['Novig-Timestamp']);
    const date = new Date(serverNow()).toUTCString();
    if (Math.abs(ts - serverNow()) > 30000) {
      return new Response(JSON.stringify({ code: 'SIGNATURE_REJECTED', message: 'novig-timestamp is too old' }), { status: 401, headers: { date } });
    }
    return new Response(JSON.stringify({ ts: serverNow() }), { status: 200, headers: { date } });
  };
  const client = new NovigClient({ keyId: 'k', privateKey, fetchImpl: fakeFetch });
  const offset = await client.syncClock();
  assert.ok(Math.abs(offset - 120000) < 2000, `offset ${offset}`);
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
  assert.deepStrictEqual([...levels], [{ milli: 665, qty: 70 }, { milli: 670, qty: 40 }, { milli: 700, qty: 500 }]);
  const plan = planTake(levels, 110, 670);
  assert.strictEqual(plan.filled, 110);
  assert.strictEqual(plan.worstMilli, 670);
  assert.ok(Math.abs(plan.avgMilli / 1000 - 0.66682) < 1e-5);
  assert.strictEqual(planTake(levels, 110, 660).filled, 0);
});

test('a book cut off at the depth limit is reported as truncated', () => {
  const bids = Array.from({ length: BOOK_DEPTH }, (_, i) => ({ orderId: `d${i}`, price: fromMilliStr(300 - 5 * i), qty: 1 }));
  const levels = takeLevels({ orders: { [B]: bids } }, MARKET, A);
  assert.strictEqual(levels.length, BOOK_DEPTH);
  assert.strictEqual(levels.truncated, true);
  assert.strictEqual(takeLevels(BOOK, MARKET, A).truncated, false);
});
const fromMilliStr = m => (m / 1000).toFixed(3);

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

// A mock exchange over HTTP, so the real CLI path (env, fetch, signing) runs.
// `opts.book` and `opts.order` override the book and the order status the exchange reports.
async function startMock(opts = {}) {
  const http = require('http');
  const { execFile } = require('child_process');
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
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
      if (u.pathname === `/v3/catalog/markets/${MARKET.marketId}/book`) return send(200, opts.book || BOOK);
      if (u.pathname === '/v3/orders' && req.method === 'POST') {
        if (opts.dropPlace) return req.socket.destroy();
        placed.push(JSON.parse(body));
        return send(201, { orderId: 'ord-1' });
      }
      if (u.pathname === '/v3/orders/ord-1') {
        const o = placed[0];
        return send(200, { orderId: 'ord-1', marketId: MARKET.marketId, outcomeId: o.outcomeId, price: o.price, qty: o.qty, tif: o.tif, remaining: 0, status: 'FILLED', createdTs: Date.now(), ...opts.order });
      }
      if (u.pathname === '/v3/portfolio/fills') {
        if (opts.order && opts.order.status !== 'FILLED') return send(200, { items: [] });
        return send(200, { items: [
          { fillId: 'f1', orderId: 'ord-1', qty: 70, cost: '0.46550', fee: '0.00936', taker: true },
          { fillId: 'f2', orderId: 'ord-1', qty: 40, cost: '0.26800', fee: '0.00531', taker: true },
        ] });
      }
      send(404, { code: 'NOT_FOUND', path: u.pathname });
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
  return { run, placed, close: () => server.close() };
}

const TAKE = ['take', '--market', MARKET.marketId, '--outcome', 'HOME'];

test('taker CLI end to end against a mock exchange', async () => {
  const mock = await startMock();
  const { run, placed } = mock;
  try {
    const dry = await run([...TAKE, '--qty', '110', '--max-price', '0.67', '--dry-run']);
    assert.strictEqual(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /Book says: 110 @ avg 0\.6668/);
    assert.strictEqual(placed.length, 0);

    const real = await run([...TAKE, '--qty', '110', '--max-price', '0.67']);
    assert.strictEqual(real.code, 0, real.stderr);
    assert.deepStrictEqual({ ...placed[0], clientId: undefined }, { outcomeId: A, price: '0.670', qty: 110, tif: 'IOC', clientId: undefined });
    assert.match(real.stdout, /Filled 110\/110 @ avg 0\.6668/);

    const none = await run([...TAKE, '--qty', '10', '--max-price', '0.60']);
    assert.match(none.stdout, /No order sent/);
    assert.strictEqual(placed.length, 1);

    const capped = await run([...TAKE, '--qty', '10', '--max-price', '0.6699', '--dry-run']);
    assert.match(capped.stdout, /"price":"0\.665"/);
  } finally {
    mock.close();
  }
});

test('--help prints usage instead of crashing', async () => {
  const mock = await startMock();
  try {
    const r = await mock.run(['--help']);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /Usage:/);
  } finally { mock.close(); }
});

test('commands that need an id refuse to run without one', async () => {
  const mock = await startMock();
  try {
    for (const cmd of ['cancel', 'book']) {
      const r = await mock.run([cmd]);
      assert.notStrictEqual(r.code, 0);
      assert.match(r.stderr, /needs an? .*id/i);
    }
  } finally { mock.close(); }
});

test('FOK is still sent when the book is cut off at the depth limit', async () => {
  // 20 price levels of 1 contract each, all under the max: the REST book can't show what lies beyond.
  const bids = Array.from({ length: BOOK_DEPTH }, (_, i) => ({ orderId: `d${i}`, price: fromMilliStr(300 - 5 * i), qty: 1 }));
  const mock = await startMock({ book: { marketId: MARKET.marketId, seq: 1, orders: { [B]: bids, [A]: [] } } });
  try {
    const r = await mock.run([...TAKE, '--qty', '50', '--max-price', '0.99', '--tif', 'FOK', '--dry-run']);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /at least 20/);
    assert.match(r.stdout, /would send POST/);
  } finally { mock.close(); }
});

test('a rejected order is reported as rejected', async () => {
  const mock = await startMock({ order: { status: 'REJECTED', remaining: 0 } });
  try {
    const r = await mock.run([...TAKE, '--qty', '10', '--max-price', '0.67']);
    assert.match(r.stdout, /REJECTED/);
  } finally { mock.close(); }
});

test('a network failure while placing warns that the order may exist', async () => {
  const mock = await startMock({ dropPlace: true });
  try {
    const r = await mock.run([...TAKE, '--qty', '10', '--max-price', '0.67']);
    assert.notStrictEqual(r.code, 0);
    assert.match(r.stderr, /may have been placed/);
  } finally { mock.close(); }
});
