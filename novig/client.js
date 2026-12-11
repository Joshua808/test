// Minimal client for the Novig v3 trading API (https://docs.novig.com).
// No dependencies: Node 18+ crypto and fetch.
//
// Every request is signed with the NOVIG-V3 scheme:
//   NOVIG-V3\n{unix_millis}\n{METHOD}\n{path}\n{canonical_query}\n{sha256_hex(body)}
// sent in the Novig-Key-Id, Novig-Timestamp and Novig-Signature headers.

const crypto = require('crypto');
const fs = require('fs');

const HOSTS = {
  paper: 'https://api.paper.novig.com',
  production: 'https://api.novig.com',
};

// ---------- signing ----------

const UNRESERVED = /[A-Za-z0-9\-._~]/;

// Percent-encode everything except RFC 3986 unreserved characters, with uppercase hex.
function encodePart(str) {
  let out = '';
  for (const byte of Buffer.from(str, 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += byte < 0x80 && UNRESERVED.test(ch) ? ch : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

// Decode %XX sequences as UTF-8. A bare "+" stays a literal "+".
function decodePart(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    throw new Error(`Query part "${str}" has a malformed percent-escape. Write a literal % as %25.`);
  }
}

function canonicalQuery(rawQuery) {
  if (!rawQuery) return '';
  const pairs = rawQuery.split('&').map(token => {
    const i = token.indexOf('=');
    const name = i === -1 ? token : token.slice(0, i);
    const value = i === -1 ? '' : token.slice(i + 1);
    return [encodePart(decodePart(name)), encodePart(decodePart(value))];
  });
  // Encoded parts are pure ASCII, so string comparison is bytewise.
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  pairs.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  return pairs.map(([n, v]) => `${n}=${v}`).join('&');
}

function sha256Hex(body) {
  return crypto.createHash('sha256').update(body).digest('hex');
}

function stringToSign({ timestamp, method, path, query = '', body = '' }) {
  return ['NOVIG-V3', String(timestamp), method.toUpperCase(), path, canonicalQuery(query), sha256Hex(body)].join('\n');
}

// Ed25519 signs the string directly; P-256 is ECDSA with SHA-256, DER-encoded (Node's default).
function signString(str, privateKey) {
  const key = toPrivateKey(privateKey);
  const type = key.asymmetricKeyType;
  if (type === 'ed25519') return crypto.sign(null, Buffer.from(str, 'utf8'), key).toString('base64');
  if (type === 'ec') return crypto.sign('sha256', Buffer.from(str, 'utf8'), key).toString('base64');
  throw new Error(`Unsupported key type "${type}". Novig keys are Ed25519 or P-256.`);
}

// Accept a KeyObject or PEM text. PEMs pasted into .env files often carry literal "\n"
// sequences in place of line breaks, which OpenSSL can't parse, so turn those back into newlines.
function toPrivateKey(key) {
  if (key instanceof crypto.KeyObject) return key;
  if (typeof key === 'string') key = key.replace(/\\n/g, '\n');
  return crypto.createPrivateKey(key);
}

// ---------- client ----------

class NovigError extends Error {
  constructor(status, body, method, path) {
    const code = body && typeof body === 'object' ? body.code : undefined;
    const msg = body && typeof body === 'object' ? body.message || JSON.stringify(body) : String(body || '').slice(0, 300);
    super(`${method} ${path} -> ${status}${code ? ` ${code}` : ''}: ${msg}`);
    this.status = status;
    this.code = code;
    this.body = body;
    this.serverDate = null; // the response's Date header, as Unix ms, when present
  }
}

class NovigClient {
  // keyId: the key's UUID. privateKey: PEM string/Buffer or a KeyObject. host: URL or "paper"/"production".
  constructor({ keyId, privateKey, host = 'paper', fetchImpl = globalThis.fetch, clockOffsetMs = 0 }) {
    if (!keyId) throw new Error('keyId is required');
    if (!privateKey) throw new Error('privateKey is required');
    this.keyId = keyId;
    this.key = toPrivateKey(privateKey);
    this.host = (HOSTS[host] || host).replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.clockOffsetMs = clockOffsetMs;
  }

  static fromEnv(env = process.env) {
    const pem = env.NOVIG_PRIVATE_KEY || (env.NOVIG_KEY_FILE && fs.readFileSync(env.NOVIG_KEY_FILE, 'utf8'));
    if (!env.NOVIG_KEY_ID || !pem) {
      throw new Error('Set NOVIG_KEY_ID and NOVIG_KEY_FILE (path to your PEM) — or NOVIG_PRIVATE_KEY with the PEM text.');
    }
    return new NovigClient({ keyId: env.NOVIG_KEY_ID, privateKey: pem, host: env.NOVIG_HOST || 'paper' });
  }

  // Measure our clock against the server's (requests must be within ±30 s).
  // /v3/time itself checks the timestamp, so when our clock is too far off it answers 401.
  // Then take a rough offset from the response's Date header (1 s resolution) and ask again.
  async syncClock() {
    const ask = async () => {
      const sent = Date.now();
      const { ts } = await this.request('GET', '/v3/time');
      this.clockOffsetMs = ts - Math.round((sent + Date.now()) / 2);
      return this.clockOffsetMs;
    };
    try {
      return await ask();
    } catch (err) {
      if (!(err instanceof NovigError) || err.status !== 401 || !/timestamp/i.test(err.message) || !err.serverDate) throw err;
      this.clockOffsetMs = err.serverDate - Date.now();
      return ask();
    }
  }

  // query: string ("a=1&b=2") or object ({ a: 1, b: [2, 3] }); body: object (sent as JSON) or string.
  // Retries 429/503 only for safe methods. A POST is never resent: a resent place is a second order.
  async request(method, path, { query, body, retries = 2 } = {}) {
    method = method.toUpperCase();
    const qs = typeof query === 'string' ? query : buildQuery(query);
    const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const url = this.host + path + (qs ? `?${qs}` : '');

    for (let attempt = 0; ; attempt++) {
      const timestamp = Date.now() + this.clockOffsetMs;
      const headers = {
        'Novig-Key-Id': this.keyId,
        'Novig-Timestamp': String(timestamp),
        'Novig-Signature': signString(stringToSign({ timestamp, method, path, query: qs, body: raw }), this.key),
        Accept: 'application/json',
      };
      if (raw) headers['Content-Type'] = 'application/json';

      const res = await this.fetch(url, { method, headers, body: raw || undefined });
      const text = await res.text();
      let data = text;
      try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }

      if (res.ok) return data;

      const safe = method === 'GET' || method === 'DELETE';
      if (safe && (res.status === 429 || res.status === 503) && attempt < retries) {
        const wait = Number(res.headers.get('retry-after')) * 1000 || 500 * 2 ** attempt;
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      const err = new NovigError(res.status, data, method, path);
      const date = Date.parse(res.headers.get('date') || '');
      if (Number.isFinite(date)) err.serverDate = date;
      throw err;
    }
  }

  // ----- convenience wrappers -----
  time() { return this.request('GET', '/v3/time'); }
  echo(body = { hello: 'novig' }) { return this.request('POST', '/v3/echo', { body }); }
  limits() { return this.request('GET', '/v3/limits'); }
  ticks() { return this.request('GET', '/v3/exchange/ticks'); }
  exchangeStatus() { return this.request('GET', '/v3/exchange/status'); }

  markets(query = {}) { return this.request('GET', '/v3/catalog/markets', { query }); }
  market(id) { return this.request('GET', `/v3/catalog/markets/${id}`); }
  events(query = {}) { return this.request('GET', '/v3/catalog/events', { query }); }
  book(marketId, depth) { return this.request('GET', `/v3/catalog/markets/${marketId}/book`, { query: depth ? { depth } : undefined }); }

  placeOrder({ outcomeId, price, qty, tif = 'IOC', ttl, clientId = crypto.randomUUID() }) {
    const body = { outcomeId, price, qty, tif, clientId };
    if (ttl !== undefined) body.ttl = ttl;
    return this.request('POST', '/v3/orders', { body });
  }
  cancelOrder(id) { return this.request('DELETE', `/v3/orders/${id}`); }
  cancelAll() { return this.request('DELETE', '/v3/orders'); }
  order(id) { return this.request('GET', `/v3/orders/${id}`); }
  orders(query = {}) { return this.request('GET', '/v3/orders', { query }); }

  fills(query = {}) { return this.request('GET', '/v3/portfolio/fills', { query }); }
  positions(query = {}) { return this.request('GET', '/v3/portfolio/positions', { query }); }
  balance() { return this.request('GET', '/v3/account/balance'); }
}

function buildQuery(obj) {
  if (!obj) return '';
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    for (const item of Array.isArray(v) ? v : [v]) parts.push(`${encodePart(k)}=${encodePart(String(item))}`);
  }
  return parts.join('&');
}

// ---------- prices ----------

// Novig's price grid: 0.001–0.050 step 0.001, 0.055–0.945 step 0.005, 0.950–0.999 step 0.001.
// Prices are handled in thousandths (integers) to avoid float error.
function toMilli(price) {
  const m = Math.round(Number(price) * 1000);
  if (!Number.isFinite(m)) throw new Error(`Bad price "${price}"`);
  return m;
}
const fromMilli = m => (m / 1000).toFixed(3);

function onGrid(m) {
  if (m >= 1 && m <= 50) return true;
  if (m >= 55 && m <= 945) return m % 5 === 0;
  return m >= 950 && m <= 999;
}

// A user's max price in thousandths, cut DOWN (0.6699 -> 669, never 670), then onto the grid.
// Works on the decimal text, so float error can never round it up.
function maxPriceMilli(price) {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(String(price).trim());
  if (!m || (m[1] === '' && !m[2])) throw new Error(`Bad price "${price}"`);
  return gridFloor(Number(m[1] || 0) * 1000 + Number((m[2] || '').padEnd(3, '0').slice(0, 3)));
}

// Round a price (in thousandths) down onto the grid — a buy limit never gets worse by rounding down.
function gridFloor(m) {
  if (m > 999) m = 999;
  while (m >= 1 && !onGrid(m)) m--;
  return m;
}

module.exports = {
  HOSTS, NovigClient, NovigError,
  canonicalQuery, stringToSign, signString, sha256Hex, buildQuery,
  toMilli, fromMilli, onGrid, gridFloor, maxPriceMilli,
};
