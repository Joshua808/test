// Regression tests for spin.js. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { chromium } = require('playwright');
const { parseArgs, pickPoint } = require('../spin.js');

const SPIN = path.join(__dirname, '..', 'spin.js');
const page = name => 'file://' + path.join(__dirname, name);
const run = (args, opts = {}) => spawnSync('node', [SPIN, ...args], { encoding: 'utf8', timeout: 20000, ...opts });

test('--help shows only the usage text, not code', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Press Ctrl\+C/);
  assert.doesNotMatch(r.stdout, /require\(/);
});

test('numbers must be whole numbers', () => {
  assert.throws(() => parseArgs(['--url', 'x', '--delay', '3.5']), /--delay/);
  assert.throws(() => parseArgs(['--url', 'x', '--count', '2x']), /--count/);
  assert.equal(parseArgs(['--url', 'x', '--delay', '2000']).delay, 2000);
});

test('--key accepts any capitalisation of key names and rejects unknown keys up front', () => {
  assert.equal(parseArgs(['--url', 'x', '--key', 'space']).key, 'Space');
  assert.equal(parseArgs(['--url', 'x', '--key', 'ENTER']).key, 'Enter');
  assert.equal(parseArgs(['--url', 'x', '--key', 'a']).key, 'a');
  assert.throws(() => parseArgs(['--url', 'x', '--key', 'spacebar']), /--key/);
});

test('--pick/--key with --headless is rejected before a browser starts', () => {
  assert.throws(() => parseArgs(['--url', 'x', '--pick', '--headless']), /visible window/);
});

test('--pick/--key without a terminal fails fast instead of hanging', () => {
  const r = run(['--url', page('test-page.html'), '--key', 'Space'], { stdio: ['ignore', 'pipe', 'pipe'] });
  assert.notEqual(r.status, null, 'process hung until the timeout');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /terminal/i);
});

test('--stop-on also finds elements inside iframes', () => {
  const r = run(['--url', page('iframe-popup.html'), '--stop-on', '.out-of-credits', '--count', '3', '--delay', '50', '--headless']);
  assert.match(r.stdout, /Stop condition/);
  assert.match(r.stdout, /Finished: 0 spin/);
});

test('Ctrl+C finishes the current spin and exits cleanly', async () => {
  const c = spawn('node', [SPIN, '--url', page('test-page.html'), '--count', '0', '--delay', '300', '--headless'], { detached: true });
  let out = '';
  c.stdout.on('data', d => { out += d; });
  c.stderr.on('data', d => { out += d; });
  await new Promise(r => { const t = setInterval(() => { if (/Spin 3/.test(out)) { clearInterval(t); r(); } }, 50); });
  process.kill(-c.pid, 'SIGINT'); // a terminal sends Ctrl+C to the whole process group
  const code = await new Promise(r => c.on('exit', r));
  assert.match(out, /Stopping after the current spin/);
  assert.match(out, /Finished: \d+ spin/);
  assert.doesNotMatch(out, /Could not|closed|Error/i);
  assert.equal(code, 0);
});

test('--pick survives the page reloading while waiting for the click', async () => {
  const b = await chromium.launch();
  try {
    const p = await b.newPage();
    await p.goto(page('test-page.html'));
    const picked = pickPoint(p);
    await p.waitForTimeout(300);
    await p.reload();
    await p.waitForTimeout(300);
    await p.mouse.click(120, 80);
    assert.deepEqual(await picked, { x: 120, y: 80 });
  } finally {
    await b.close();
  }
});
