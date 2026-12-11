# auto-spin

Opens a website in a browser and clicks its "Spin" button over and over.

## Setup

```bash
npm install
npx playwright install chromium
```

## Usage

```bash
node spin.js --url https://your-site.com --selector "#spin-button" --count 200 --delay 2000
```

| Option | Default | What it does |
| --- | --- | --- |
| `--url` | (required) | Site to open |
| `--selector` | any button with "spin" in its text | CSS selector of the spin button |
| `--count` | 100 | Number of spins (`0` = keep going until stopped) |
| `--delay` | 1500 | Milliseconds to wait between spins |
| `--stop-on` | none | Stop when this element appears (e.g. an "out of credits" popup) |
| `--profile` | none | Folder that keeps cookies/logins between runs |
| `--headless` | off | Run with no visible window |

| `--pick` | off | For canvas games: you click the spin button once, then it keeps clicking that spot |
| `--click-at` | none | Click this `x,y` page position every spin (`--pick` prints it for you) |
| `--key` | none | Press this key every spin instead, e.g. `Space` |

Press Ctrl+C to stop.

## Canvas slot games (e.g. Bovada slots)

These games draw everything on a canvas, so there is no button for `--selector` to find. Use `--pick`:

```bash
node spin.js --profile ./profile --pick --count 100 \
  --url https://www.bovada.lv/casino/slots/5-reel/lawless-ladies-return-hot-drop-jackpots
```

1. A browser opens. Log in if you want real play, click the game's "Click to start", and set your bet.
2. Press Enter in the terminal.
3. The page gets a light red tint. Click the game's Spin button once.
4. It clicks that spot every 3.5 seconds (change with `--delay`) until it reaches `--count` or you press Ctrl+C.

It prints the spot it picked (for example `--click-at 1100,600`), so next time you can skip picking.
The window size is fixed at 1280x800 so that spot stays the same between runs.

The script can't read the game screen, so it doesn't know your balance or whether a bonus round has started. Watch it, and keep `--count` sensible.

**Finding the selector:** right-click the spin button, choose Inspect, then right-click the highlighted element and choose Copy → Copy selector.

If the site needs a login, run once with `--profile ./profile`, log in manually in the window that opens, and reuse the same `--profile` next time.

`npm test` runs the regression tests in `test/` (they use the local pages there, not a real site).

# Novig taker (direct API)

`novig/` talks straight to Novig's v3 trading API ([docs](https://docs.novig.com)). It uses no browser and needs nothing to install beyond Node 18+. Every request is signed with Novig's `NOVIG-V3` scheme. The signer is tested against all 30 of Novig's published signing vectors.

## Keys

1. In the Novig web app, go to **Profile → Settings → Novig API** and create a **management** key. It downloads a `.pem` file.
2. A management key can't trade. Use it to open a subaccount (`POST /v3/account/subaccounts`), which gives you a **trading** key. See the [quickstart](https://docs.novig.com/api/quickstart).
3. Point the script at the trading key:

```bash
export NOVIG_KEY_ID=<trading key uuid>
export NOVIG_KEY_FILE=./trading-key.pem   # *.pem is git-ignored
export NOVIG_HOST=paper                   # default. "production" = real money
```

Paper (`api.paper.novig.com`) is play money with the same API, so build and test there first. Paper keys don't work on production, and production keys don't work on paper.

## Usage

```bash
node novig/taker.js echo                       # checks your signature works
node novig/taker.js balance
node novig/taker.js markets --league NBA --limit 5
node novig/taker.js book <marketId>
node novig/taker.js take --market <marketId> --outcome HOME --qty 100 --max-price 0.55 --dry-run
node novig/taker.js take --market <marketId> --outcome HOME --qty 100 --max-price 0.55
node novig/taker.js fills | positions | orders
node novig/taker.js cancel <orderId> | cancel-all
```

`take` reads the order book and shows what you'd get at or under `--max-price`. Then it sends an `IOC` buy (or `FOK` with `--tif FOK`), which only matches resting orders and never rests on the book. After that it reads back the fills.

- **How prices work:** a price is a probability (`"0.540"`). On a two-outcome market, the offer to buy HOME at 0.54 is someone's bid on AWAY at 0.46.
- **When nothing is sent:** if nothing is offered under your max, no order goes out. On production, nothing goes out without `--yes`.
- **Fees:** the fee shown before sending is an estimate. The fills report the real fee.

To use it from your own code:

```js
const { NovigClient } = require('./novig/client');
const novig = NovigClient.fromEnv();
await novig.placeOrder({ outcomeId, price: '0.540', qty: 100, tif: 'IOC' });
```

- **Retries:** a place is never retried automatically, because a resent place is a second order. Reads are retried on 429.
- **Location:** Novig refuses signed requests from AZ, MI and NV, or through a VPN or proxy. It also refuses placements if your account hasn't geolocated in the app in the last 3 days.
