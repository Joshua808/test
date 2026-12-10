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

## DraftKings SGP capture (`dk-sgp-capture.user.js`)

Saves the prices DraftKings shows while you build same game parlays by hand. It runs inside your own browser tab, sends no requests and clicks nothing: it only records the replies to what you do.

1. Install it in Tampermonkey or Violentmonkey (new script, paste the file), or paste the whole file into DevTools > Console on the DraftKings page. Pasting into the console has to be redone after every page reload.
2. Build parlays as usual. A box in the bottom-right counts captured replies.
3. Click **Download JSON**. **Clear** empties the list.

The file is the raw request and reply for each capture (`time`, `url`, `method`, `status`, `request`, `response`), not yet a tidy legs-and-price list.
