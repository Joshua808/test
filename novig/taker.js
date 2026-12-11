#!/usr/bin/env node
// Novig taker: direct, signed calls to the Novig v3 API (no browser).
//
// Setup (once):
//   1. Novig web app → Profile → Settings → Novig API: create a management key (downloads a .pem).
//   2. Open a subaccount with it to get a *trading* key (only trading keys can place orders).
//   3. export NOVIG_KEY_ID=<trading key uuid>  NOVIG_KEY_FILE=./trading-key.pem
//      export NOVIG_HOST=paper   (default; use "production" for real money)
//
// Usage:
//   node novig/taker.js time | echo | balance | limits
//   node novig/taker.js markets [--league NFL] [--limit 10]
//   node novig/taker.js book <marketId>
//   node novig/taker.js take --market <marketId> --outcome <outcomeId|HOME|AWAY|YES|NO|OVER|UNDER>
//                            --qty <contracts> --max-price <0.001-0.999> [--tif IOC|FOK] [--dry-run] [--yes]
//   node novig/taker.js orders | fills | positions
//   node novig/taker.js cancel <orderId> | cancel-all
//
// "take" reads the book, works out what is available at or under --max-price, and sends an
// IOC (or FOK) buy that only matches resting orders — it never leaves an order on the book.
// On production it refuses to send unless you add --yes.

const { NovigClient, NovigError, toMilli, fromMilli, maxPriceMilli, onGrid } = require('./client');

// The REST book shows at most 20 price levels per outcome (its default and maximum).
const BOOK_DEPTH = 20;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const name = a.slice(2);
    if (['dry-run', 'yes', 'json', 'help'].includes(name)) { args[name] = true; continue; }
    if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
    args[name] = argv[++i];
  }
  return args;
}

function usage() {
  const fs = require('fs');
  const lines = fs.readFileSync(__filename, 'utf8').split('\n').slice(1);
  const end = lines.findIndex(l => !l.startsWith('//'));
  return lines.slice(0, end).map(l => l.replace(/^\/\/ ?/, '')).join('\n');
}

const fmtBid = b => (b ? `${b.price} x${b.qty}` : '—');

// Price of the best offer to BUY `outcome`, built from bids on the other outcome(s).
// In a two-outcome market, buying A at p matches a resting bid on B at 1 − p.
function takeLevels(book, market, outcomeId) {
  if (market.outcomes.length !== 2) {
    throw new Error(`Market has ${market.outcomes.length} outcomes; "take" only handles two-outcome markets.`);
  }
  const other = market.outcomes.find(o => o.outcomeId !== outcomeId);
  const bids = (book.orders && book.orders[other.outcomeId]) || [];
  // Aggregate by price; bids are best (highest) first, so our buy prices come out lowest first.
  const levels = new Map();
  for (const o of bids) {
    const buyAt = 1000 - toMilli(o.price);
    levels.set(buyAt, (levels.get(buyAt) || 0) + o.qty);
  }
  const out = [...levels.entries()].sort((a, b) => a[0] - b[0]).map(([milli, qty]) => ({ milli, qty }));
  // At the depth limit, more offers may sit beyond the last level shown.
  out.truncated = out.length >= BOOK_DEPTH;
  return out;
}

// Walk the levels up to maxMilli and qty. Returns what would fill and its average price.
function planTake(levels, qty, maxMilli) {
  let filled = 0;
  let costMilli = 0;
  let worst = null;
  for (const { milli, qty: avail } of levels) {
    if (milli > maxMilli || filled >= qty) break;
    const n = Math.min(avail, qty - filled);
    filled += n;
    costMilli += n * milli;
    worst = milli;
  }
  return { filled, avgMilli: filled ? costMilli / filled : null, worstMilli: worst };
}

// Taker fee per Novig: coefficient × P × (1 − P) × contracts × 1¢ (estimate; the fill reports the real fee).
function feeEstimate(market, filled, avgMilli) {
  // The market object has no event status, so treat "past its start time" as live play.
  const live = Date.now() >= market.startsTs;
  const rate = live ? market.fee?.live : market.fee?.preGame; // null means that phase is not charged
  if (!rate || !filled) return 0;
  const p = avgMilli / 1000;
  return Number(rate.coefficient) * p * (1 - p) * filled * 0.01;
}

function resolveOutcome(market, wanted) {
  const byId = market.outcomes.find(o => o.outcomeId === wanted);
  if (byId) return byId;
  const bySide = market.outcomes.filter(o => o.side === String(wanted).toUpperCase());
  if (bySide.length === 1) return bySide[0];
  const names = market.outcomes.map(o => `${o.side} (${o.name}) ${o.outcomeId}`).join('\n  ');
  throw new Error(`--outcome "${wanted}" matches no single outcome. This market has:\n  ${names}`);
}

function pageItems(res) {
  if (!res) return [];
  if (Array.isArray(res.items)) return res.items;
  return Object.values(res).flatMap(v => (v && Array.isArray(v.items) ? v.items : []));
}

async function take(client, args) {
  for (const k of ['market', 'outcome', 'qty', 'max-price']) if (!args[k]) throw new Error(`take needs --${k}`);
  const qty = Number(args.qty);
  if (!Number.isInteger(qty) || qty < 1) throw new Error('--qty must be a whole number ≥ 1');
  const tif = (args.tif || 'IOC').toUpperCase();
  if (!['IOC', 'FOK'].includes(tif)) throw new Error('--tif must be IOC or FOK (a taker never rests on the book)');
  const maxMilli = maxPriceMilli(args['max-price']);
  if (maxMilli < 1) throw new Error('--max-price is below the lowest price on the grid (0.001)');

  const market = await client.market(args.market);
  if (market.status !== 'OPEN') throw new Error(`Market is ${market.status}`);
  const outcome = resolveOutcome(market, args.outcome);
  const book = await client.book(market.marketId, BOOK_DEPTH);
  const levels = takeLevels(book, market, outcome.outcomeId);
  const plan = planTake(levels, qty, maxMilli);

  console.log(`${market.description}`);
  console.log(`Buying ${outcome.side} (${outcome.name}) — want ${qty} @ ≤ ${fromMilli(maxMilli)}`);
  console.log(`Offers: ${levels.slice(0, 5).map(l => `${fromMilli(l.milli)} x${l.qty}`).join(', ') || 'none'}`);

  // If every level shown is under the max and the book was cut off, more may be available beyond it.
  const maybeMore = levels.truncated && plan.filled < qty && levels[levels.length - 1].milli <= maxMilli;
  if (!plan.filled) { console.log('Nothing offered at or under your max price. No order sent.'); return; }
  if (tif === 'FOK' && plan.filled < qty && !maybeMore) {
    console.log(`Only ${plan.filled} available under your max — a FOK would be killed. No order sent.`);
    return;
  }
  const fee = feeEstimate(market, plan.filled, plan.avgMilli);
  const cost = (plan.filled * plan.avgMilli) / 1000 * 0.01;
  if (maybeMore) console.log(`The book only shows ${BOOK_DEPTH} price levels; at least ${plan.filled} are available under your max.`);
  console.log(`Book says: ${maybeMore ? 'at least ' : ''}${plan.filled} @ avg ${(plan.avgMilli / 1000).toFixed(4)} ≈ $${cost.toFixed(5)} + est. fee $${fee.toFixed(5)}`);

  // Limit at our max: the engine fills at the resting prices, which can only be better.
  const order = { outcomeId: outcome.outcomeId, price: fromMilli(maxMilli), qty, tif };
  if (args['dry-run']) { console.log('Dry run, would send POST /v3/orders', JSON.stringify(order)); return; }
  if (/api\.novig\.com/.test(client.host) && !args.yes) {
    console.log('This is PRODUCTION (real money). Re-run with --yes to send. No order sent.');
    return;
  }

  let placed;
  try {
    placed = await client.placeOrder(order);
  } catch (err) {
    // No HTTP answer means we can't tell whether the exchange got the order. Resending could double it.
    if (!(err instanceof NovigError)) {
      throw new Error(`${err.message} — the order may have been placed. Check "orders" and "fills" before trying again.`);
    }
    throw err;
  }
  console.log(`Sent ${tif}: orderId ${placed.orderId}`);

  // 201 only means queued: the engine can still reject it. Wait for the order to finish
  // (IOC/FOK never rest, so it ends FILLED, CANCELED or REJECTED), then read its fills.
  // GET /v3/orders/{id} can 404 for a moment until the read replica catches up.
  let status = null;
  for (let i = 0; i < 8; i++) {
    await new Promise(r => setTimeout(r, 250 * (i + 1)));
    try {
      const o = await client.order(placed.orderId);
      status = o.status;
      if (!['PENDING', 'OPEN'].includes(status)) break;
    } catch (err) {
      if (!(err instanceof NovigError && err.status === 404)) throw err;
    }
  }
  if (status === 'REJECTED') { console.log('The exchange REJECTED the order. Nothing filled.'); return; }
  if (!status || status === 'PENDING' || status === 'OPEN') {
    console.log(`Order status is ${status || 'not visible yet'}. Check with: node novig/taker.js fills`);
    return;
  }

  const fills = pageItems(await client.fills({ order: placed.orderId }));
  if (!fills.length) { console.log(`Order ${status}: nothing filled.`); return; }
  const got = fills.reduce((s, f) => s + f.qty, 0);
  const paid = fills.reduce((s, f) => s + Number(f.cost), 0);
  const fees = fills.reduce((s, f) => s + Number(f.fee || 0), 0);
  console.log(`Filled ${got}/${qty} @ avg ${(100 * paid / got).toFixed(4)} — cost $${paid.toFixed(5)}, fee $${fees.toFixed(5)}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || cmd === 'help' || args.help) { console.log(usage()); return; }

  const needsId = { cancel: 'an order id', book: 'a market id' };
  if (needsId[cmd] && !args._[1]) throw new Error(`"${cmd}" needs ${needsId[cmd]}: node novig/taker.js ${cmd} <id>`);

  const client = NovigClient.fromEnv();
  const skew = await client.syncClock();
  if (Math.abs(skew) > 5000) console.warn(`Note: your clock is ${skew} ms off the server's; correcting for it.`);
  const show = x => console.log(JSON.stringify(x, null, 2));

  switch (cmd) {
    case 'time': return show(await client.time());
    case 'echo': return show(await client.echo());
    case 'balance': return show(await client.balance());
    case 'limits': return show(await client.limits());
    case 'orders': return show(await client.orders());
    case 'fills': return show(await client.fills({ limit: args.limit || 20 }));
    case 'positions': return show(await client.positions());
    case 'cancel': return show(await client.cancelOrder(args._[1]));
    case 'cancel-all': return show(await client.cancelAll());
    case 'book': {
      const [market, book] = await Promise.all([client.market(args._[1]), client.book(args._[1])]);
      if (args.json) return show(book);
      console.log(market.description);
      for (const o of market.outcomes) {
        const bids = (book.orders[o.outcomeId] || []).slice(0, 5).map(b => `${b.price} x${b.qty}`).join(', ');
        console.log(`  ${o.side.padEnd(5)} ${o.name.padEnd(28)} bids: ${bids || '—'}`);
      }
      return;
    }
    case 'markets': {
      const res = await client.markets({ league: args.league, marketType: args.type, limit: args.limit || 10, after: args.after });
      if (args.json) return show(res);
      for (const m of res.items) {
        console.log(`${m.marketId}  ${m.marketType}  ${m.description}`);
        for (const o of m.outcomes) console.log(`    ${o.side.padEnd(5)} ${o.outcomeId}  ${o.name}  bid ${fmtBid(o.bid)}`);
      }
      if (res.next) console.log(`(more: --after ${res.next})`);
      return;
    }
    case 'take': return take(client, args);
    default: throw new Error(`Unknown command "${cmd}". Run with no arguments for help.`);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error(err instanceof NovigError ? `Novig: ${err.message}` : `Error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { takeLevels, planTake, feeEstimate, resolveOutcome, pageItems, onGrid, BOOK_DEPTH };
