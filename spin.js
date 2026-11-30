#!/usr/bin/env node
// Opens a site in a browser and clicks its "spin" button repeatedly.
//
// Usage:
//   node spin.js --url https://example.com --selector "#spin" [options]
//
// Options:
//   --url <url>          Site to open (required)
//   --selector <css>     CSS selector of the spin button (default: a button whose text contains "spin")
//   --count <n>          Number of spins (default: 100, use 0 for unlimited)
//   --delay <ms>         Wait between spins in milliseconds (default: 1500, or 3500 for canvas games)
//   --stop-on <css>      Stop when an element matching this selector appears (e.g. an "out of credits" popup)
//   --headless           Run without a visible browser window
//   --profile <dir>      Keep cookies/logins in this folder between runs
//
// For games drawn on a canvas (most online slots) there is no button to select, so click a spot instead:
//   --pick               You click the spin button once; the script then keeps clicking that spot
//   --click-at <x,y>     Click this page position every spin (printed by --pick so you can reuse it)
//   --key <key>          Press a key every spin instead (e.g. Space), after you click into the game once
//
// Press Ctrl+C to stop at any time.

const fs = require('fs');
const { chromium } = require('playwright');

// Fixed size so --click-at positions stay the same between runs.
const VIEWPORT = { width: 1280, height: 800 };

// Named keys Playwright understands, so "space" or "ENTER" can be fixed up before the first spin.
const KEY_NAMES = [
  'Space', 'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
];

function wholeNumber(name, value) {
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, got "${value}"`);
  return Number(value);
}

function keyName(value) {
  if ([...value].length === 1) return value; // a single character such as "a" or " "
  const match = KEY_NAMES.find(k => k.toLowerCase() === value.toLowerCase());
  if (!match) throw new Error(`--key: unknown key "${value}". Use a single character or one of: ${KEY_NAMES.join(', ')}`);
  return match;
}

function usage() {
  const lines = fs.readFileSync(__filename, 'utf8').split('\n').slice(1);
  const end = lines.findIndex(l => !l.startsWith('//'));
  return lines.slice(0, end).map(l => l.replace(/^\/\/ ?/, '')).join('\n');
}

function parseArgs(argv) {
  const opts = {
    url: null,
    selector: null,
    count: 100,
    delay: null,
    stopOn: null,
    headless: false,
    profile: null,
    pick: false,
    clickAt: null,
    key: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    switch (a) {
      case '--url': opts.url = next(); break;
      case '--selector': opts.selector = next(); break;
      case '--count': opts.count = wholeNumber('--count', next()); break;
      case '--delay': opts.delay = wholeNumber('--delay (milliseconds)', next()); break;
      case '--pick': opts.pick = true; break;
      case '--click-at': {
        const v = next();
        const m = /^(\d+),(\d+)$/.exec(v);
        if (!m) throw new Error(`--click-at needs x,y like 850,640, got "${v}"`);
        opts.clickAt = { x: Number(m[1]), y: Number(m[2]) };
        break;
      }
      case '--key': opts.key = keyName(next()); break;
      case '--stop-on': opts.stopOn = next(); break;
      case '--headless': opts.headless = true; break;
      case '--profile': opts.profile = next(); break;
      case '--wait-enabled': break; // older option; waiting is always on
      case '-h':
      case '--help':
        console.log(usage());
        process.exit(0);
      default:
        throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!opts.url) throw new Error('--url is required (try --help)');
  if ([opts.selector, opts.pick, opts.clickAt, opts.key].filter(Boolean).length > 1) {
    throw new Error('Use only one of --selector, --pick, --click-at, --key');
  }
  if (opts.headless && (opts.pick || opts.key)) {
    throw new Error('--pick and --key need a visible window (drop --headless)');
  }
  // Canvas games give no "ready" signal, so leave time for the reels to finish.
  if (opts.delay === null) opts.delay = (opts.pick || opts.clickAt || opts.key) ? 3500 : 1500;
  return opts;
}

function waitForEnter(prompt) {
  return new Promise((resolve, reject) => {
    process.stdout.write(prompt);
    const onData = () => { done(); resolve(); };
    const onEnd = () => { done(); reject(new Error('Input closed before Enter was pressed.')); };
    const done = () => {
      process.stdin.off('data', onData).off('end', onEnd);
      process.stdin.pause();
    };
    process.stdin.on('data', onData).on('end', onEnd);
    process.stdin.resume();
  });
}

// Covers the page with a see-through layer and returns where the user clicks.
function showPickOverlay() {
  return new Promise(resolve => {
    const show = () => {
      const o = document.createElement('div');
      o.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(255,0,0,.08)';
      const tip = document.createElement('div');
      tip.textContent = 'Click the SPIN button';
      tip.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);padding:8px 14px;background:#111;color:#fff;font:16px sans-serif;border-radius:6px;pointer-events:none';
      o.appendChild(tip);
      o.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        o.remove();
        resolve({ x: Math.round(e.clientX), y: Math.round(e.clientY) });
      }, { once: true });
      document.body.appendChild(o);
    };
    if (document.body) show();
    else addEventListener('DOMContentLoaded', show, { once: true });
  });
}

// If the page reloads or navigates while waiting (the overlay is wiped with it), show the overlay again.
async function pickPoint(page) {
  for (;;) {
    try {
      return await page.evaluate(showPickOverlay);
    } catch (err) {
      if (!/Execution context was destroyed|navigat/i.test(err.message)) throw err;
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }
  }
}

// Checks every frame, because games usually run inside an iframe.
async function anyFrameShows(page, selector) {
  for (const frame of page.frames()) {
    if (await frame.locator(selector).first().isVisible().catch(() => false)) return true;
  }
  return false;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if ((opts.pick || opts.key) && !process.stdin.isTTY) {
    throw new Error('--pick and --key need to be run from a terminal, because they wait for you to press Enter. Use --click-at x,y instead.');
  }

  // Playwright's own Ctrl+C handling kills the browser mid-spin; this script stops cleanly instead.
  const launchOpts = { headless: opts.headless, handleSIGINT: false };
  let context, browser;
  if (opts.profile) {
    context = await chromium.launchPersistentContext(opts.profile, { ...launchOpts, viewport: VIEWPORT });
  } else {
    browser = await chromium.launch(launchOpts);
    context = await browser.newContext({ viewport: VIEWPORT });
  }
  const shutdown = async () => {
    await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  };

  let spinning = false;
  let stopping = false;
  process.on('SIGINT', () => {
    if (stopping) process.exit(130);
    stopping = true;
    if (spinning) {
      console.log('\nStopping after the current spin... (Ctrl+C again to force quit)');
    } else {
      console.log('\nStopped.');
      shutdown().then(() => process.exit(130));
    }
  });

  try {
    const page = context.pages()[0] || await context.newPage();
    console.log(`Opening ${opts.url}`);
    await page.goto(opts.url, { waitUntil: 'domcontentloaded' });

    let spinOnce;
    if (opts.pick || opts.clickAt || opts.key) {
      if (opts.pick || opts.key) {
        await waitForEnter('Get the game to the point where the Spin button is showing (log in, click "start", set your bet), then press Enter here... ');
      }
      let point = opts.clickAt;
      if (opts.pick) {
        point = await pickPoint(page);
        console.log(`Spin button at ${point.x},${point.y}  (next time you can use: --click-at ${point.x},${point.y})`);
      }
      spinOnce = point
        ? () => page.mouse.click(point.x, point.y)
        : () => page.keyboard.press(opts.key);
    } else {
      const button = opts.selector
        ? page.locator(opts.selector).first()
        : page.getByRole('button', { name: /spin/i }).first();
      await button.waitFor({ state: 'visible', timeout: 30000 });
      console.log('Found the spin button.');
      // Waits until the button is clickable again (many spin buttons disable while spinning).
      spinOnce = () => button.click({ timeout: 30000 });
    }
    if (stopping) return;
    console.log('Starting.');
    spinning = true;

    const total = opts.count === 0 ? Infinity : opts.count;
    let done = 0;
    while (done < total && !stopping) {
      if (opts.stopOn && await anyFrameShows(page, opts.stopOn)) {
        console.log(`Stop condition "${opts.stopOn}" appeared. Stopping.`);
        break;
      }
      try {
        await spinOnce();
        done++;
        console.log(`Spin ${done}${total === Infinity ? '' : `/${total}`}`);
      } catch (err) {
        console.log(`Spin failed: ${err.message.split('\n')[0]}`);
        break;
      }
      if (done < total && !stopping) await sleep(opts.delay);
    }
    console.log(`Finished: ${done} spin(s).`);
  } catch (err) {
    if (stopping) return; // Ctrl+C during setup closes the browser, which aborts whatever was waiting.
    throw err;
  } finally {
    if (!stopping || spinning) await shutdown();
  }
}

module.exports = { parseArgs, pickPoint };

if (require.main === module) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
