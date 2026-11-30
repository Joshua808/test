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
//   --delay <ms>         Wait between spins in ms (default: 1500)
//   --wait-enabled       Wait for the button to become enabled before each click (default: on)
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

const { chromium } = require('playwright');

function parseArgs(argv) {
  const opts = {
    url: null,
    selector: null,
    count: 100,
    delay: 1500,
    stopOn: null,
    headless: false,
    profile: null,
    pick: false,
    clickAt: null,
    key: null,
    delaySet: false,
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
      case '--count': opts.count = parseInt(next(), 10); break;
      case '--delay': opts.delay = parseInt(next(), 10); opts.delaySet = true; break;
      case '--pick': opts.pick = true; break;
      case '--click-at': {
        const [x, y] = next().split(',').map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('--click-at needs x,y like 850,640');
        opts.clickAt = { x, y };
        break;
      }
      case '--key': opts.key = next(); break;
      case '--stop-on': opts.stopOn = next(); break;
      case '--headless': opts.headless = true; break;
      case '--profile': opts.profile = next(); break;
      case '--wait-enabled': break; // always on; kept for clarity
      case '-h':
      case '--help':
        console.log(require('fs').readFileSync(__filename, 'utf8').split('\n').slice(1, 25).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        process.exit(0);
      default:
        throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!opts.url) throw new Error('--url is required (try --help)');
  if (Number.isNaN(opts.count) || opts.count < 0) throw new Error('--count must be 0 or more');
  if (Number.isNaN(opts.delay) || opts.delay < 0) throw new Error('--delay must be 0 or more');
  if ([opts.selector, opts.pick, opts.clickAt, opts.key].filter(Boolean).length > 1) {
    throw new Error('Use only one of --selector, --pick, --click-at, --key');
  }
  // Canvas games give no "ready" signal, so leave time for the reels to finish.
  if ((opts.pick || opts.clickAt || opts.key) && !opts.delaySet) opts.delay = 3500;
  return opts;
}

function waitForEnter(prompt) {
  return new Promise(resolve => {
    process.stdout.write(prompt);
    process.stdin.resume();
    process.stdin.once('data', () => { process.stdin.pause(); resolve(); });
  });
}

// Covers the page with a see-through layer and returns where the user clicks.
async function pickPoint(page) {
  return page.evaluate(() => new Promise(resolve => {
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
  }));
}

// Fixed size so --click-at positions stay the same between runs.
const VIEWPORT = { width: 1280, height: 800 };

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let context, browser;
  if (opts.profile) {
    context = await chromium.launchPersistentContext(opts.profile, { headless: opts.headless, viewport: VIEWPORT });
  } else {
    browser = await chromium.launch({ headless: opts.headless });
    context = await browser.newContext({ viewport: VIEWPORT });
  }

  let stopping = false;
  process.on('SIGINT', () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log('\nStopping after the current spin... (Ctrl+C again to force quit)');
  });

  const page = context.pages()[0] || await context.newPage();
  console.log(`Opening ${opts.url}`);
  await page.goto(opts.url, { waitUntil: 'domcontentloaded' });

  let spinOnce;
  if (opts.pick || opts.clickAt || opts.key) {
    if (opts.headless && !opts.clickAt) throw new Error('--pick and --key need a visible window (drop --headless)');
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
  console.log('Starting.');

  const total = opts.count === 0 ? Infinity : opts.count;
  let done = 0;
  while (done < total && !stopping) {
    if (opts.stopOn && await page.locator(opts.stopOn).first().isVisible().catch(() => false)) {
      console.log(`Stop condition "${opts.stopOn}" appeared. Stopping.`);
      break;
    }
    try {
      await spinOnce();
      done++;
      console.log(`Spin ${done}${total === Infinity ? '' : `/${total}`}`);
    } catch (err) {
      console.log(`Could not click the spin button: ${err.message.split('\n')[0]}`);
      break;
    }
    await sleep(opts.delay);
  }

  console.log(`Finished: ${done} spin(s).`);
  await context.close();
  if (browser) await browser.close();
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
