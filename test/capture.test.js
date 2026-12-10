// Tests for dk-sgp-capture.user.js against a local page and server (no real site).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('playwright');

const SCRIPT = path.join(__dirname, '..', 'dk-sgp-capture.user.js');
const HTML = fs.readFileSync(path.join(__dirname, 'capture-page.html'));

test('records priced replies from fetch and XHR and downloads them as JSON', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(HTML);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: req.url, odds: '+450' }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  let browser;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.addInitScript({ path: SCRIPT });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.addScriptTag({ path: SCRIPT }); // pasting it a second time must not double-record
    for (const id of ['f', 'x', 'g', 's']) await page.click('#' + id);
    await page.waitForFunction(() => window.__dkSgpCapture.records.length >= 3);
    await page.waitForTimeout(200);

    const recs = await page.evaluate(() => window.__dkSgpCapture.records);
    assert.deepEqual(recs.map(r => new URL(r.url).pathname).sort(),
      ['/api/other', '/api/sgp/events/1', '/api/wager/price']); // plain unrelated GET is skipped
    const priced = recs.find(r => r.url.endsWith('/api/wager/price'));
    assert.deepEqual(priced.request, { legs: ['a', 'b'] });
    assert.equal(priced.response.odds, '+450');
    assert.deepEqual(recs.find(r => r.url.endsWith('/api/other')).request, { legs: ['c'] });
    assert.equal(await page.textContent('#dk-sgp-capture b'), '3');
    assert.equal(await page.locator('#dk-sgp-capture').count(), 1);

    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('text=Download JSON')]);
    const saved = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
    assert.equal(saved.captured.length, 3);
    assert.match(dl.suggestedFilename(), /^dk-sgp-.*\.json$/);

    await page.click('text=Clear');
    assert.equal(await page.evaluate(() => window.__dkSgpCapture.records.length), 0);
  } finally {
    if (browser) await browser.close();
    server.close();
  }
});
