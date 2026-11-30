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

Press Ctrl+C to stop.

**Finding the selector:** right-click the spin button, choose Inspect, then right-click the highlighted element and choose Copy → Copy selector.

If the site needs a login, run once with `--profile ./profile`, log in manually in the window that opens, and reuse the same `--profile` next time.

`test-page.html` is a local page with a fake spin button for trying the script out (`npm test`).
