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
      case '--delay': opts.delay = parseInt(next(), 10); break;
      case '--stop-on': opts.stopOn = next(); break;
      case '--headless': opts.headless = true; break;
      case '--profile': opts.profile = next(); break;
      case '--wait-enabled': break; // always on; kept for clarity
      case '-h':
      case '--help':
        console.log(require('fs').readFileSync(__filename, 'utf8').split('\n').slice(1, 19).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        process.exit(0);
      default:
        throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!opts.url) throw new Error('--url is required (try --help)');
  if (Number.isNaN(opts.count) || opts.count < 0) throw new Error('--count must be 0 or more');
  if (Number.isNaN(opts.delay) || opts.delay < 0) throw new Error('--delay must be 0 or more');
  return opts;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let context, browser;
  if (opts.profile) {
    context = await chromium.launchPersistentContext(opts.profile, { headless: opts.headless, viewport: null });
  } else {
    browser = await chromium.launch({ headless: opts.headless });
    context = await browser.newContext({ viewport: null });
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

  const button = opts.selector
    ? page.locator(opts.selector).first()
    : page.getByRole('button', { name: /spin/i }).first();

  await button.waitFor({ state: 'visible', timeout: 30000 });
  console.log('Found the spin button. Starting.');

  const total = opts.count === 0 ? Infinity : opts.count;
  let done = 0;
  while (done < total && !stopping) {
    if (opts.stopOn && await page.locator(opts.stopOn).first().isVisible().catch(() => false)) {
      console.log(`Stop condition "${opts.stopOn}" appeared. Stopping.`);
      break;
    }
    try {
      // Wait until the button is clickable again (many spin buttons disable while spinning).
      await button.click({ timeout: 30000 });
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
