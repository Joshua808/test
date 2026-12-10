// ==UserScript==
// @name         DraftKings SGP capture
// @description  Records the prices DraftKings sends back while you build same game parlays by hand, and saves them as JSON.
// @match        https://sportsbook.draftkings.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
//
// Two ways to use it:
//   1. Install in Tampermonkey/Violentmonkey (best: it starts before the page does).
//   2. Or open DevTools > Console on the DraftKings page, paste this whole file, press Enter.
// Then build parlays as usual. A small box in the bottom-right counts what was
// captured; "Download JSON" saves it. It only reads replies to what you do
// yourself: it sends no requests and clicks nothing.
(function () {
  'use strict';
  if (window.__dkSgpCapture) return;

  // GET requests are recorded only when the address looks betslip/parlay related;
  // every non-GET JSON reply is recorded, since pricing calls are POSTs.
  const INTERESTING = /sgp|parlay|betslip|wager|calculat|pric|combin/i;
  const records = [];
  let countEl = null;

  const parse = text => {
    if (typeof text !== 'string' || !text) return text == null ? null : text;
    try { return JSON.parse(text); } catch { return text; }
  };

  function keep(method, url) {
    return method !== 'GET' || INTERESTING.test(url);
  }

  function add(rec) {
    if (rec.response === null || typeof rec.response !== 'object') return; // JSON replies only
    records.push({ time: new Date().toISOString(), ...rec });
    if (countEl) countEl.textContent = String(records.length);
  }

  // ---- fetch ----
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const isReq = typeof Request !== 'undefined' && input instanceof Request;
        const url = new URL(isReq ? input.url : String(input), location.href).href;
        const method = ((init && init.method) || (isReq && input.method) || 'GET').toUpperCase();
        if (keep(method, url)) {
          const body = init && typeof init.body === 'string' ? Promise.resolve(init.body)
            : isReq && method !== 'GET' ? input.clone().text().catch(() => null)
            : Promise.resolve(null);
          p.then(res => Promise.all([body, res.clone().text()]).then(([reqText, resText]) =>
            add({ url, method, status: res.status, request: parse(reqText), response: parse(resText) })
          )).catch(() => {});
        }
      } catch { /* never break the page */ }
      return p;
    };
  }

  // ---- XMLHttpRequest ----
  const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XHR) {
    const open = XHR.open, send = XHR.send;
    XHR.open = function (method, url) {
      try { this.__cap = { method: String(method).toUpperCase(), url: new URL(String(url), location.href).href }; } catch {}
      return open.apply(this, arguments);
    };
    XHR.send = function (body) {
      const c = this.__cap;
      if (c && keep(c.method, c.url)) {
        this.addEventListener('load', () => {
          try {
            const raw = this.responseType === 'json' ? this.response
              : (this.responseType === '' || this.responseType === 'text') ? parse(this.responseText) : null;
            add({ url: c.url, method: c.method, status: this.status,
                  request: parse(typeof body === 'string' ? body : null), response: raw });
          } catch {}
        });
      }
      return send.apply(this, arguments);
    };
  }

  function download() {
    const blob = new Blob([JSON.stringify({ page: location.href, captured: records }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'dk-sgp-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function clear() {
    records.length = 0;
    if (countEl) countEl.textContent = '0';
  }

  function panel() {
    const box = document.createElement('div');
    box.id = 'dk-sgp-capture';
    box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;background:#111;color:#fff;' +
      'font:13px/1.4 sans-serif;padding:8px 10px;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.4)';
    const label = document.createElement('span');
    label.textContent = 'SGP capture: ';
    countEl = document.createElement('b');
    countEl.textContent = String(records.length);
    const btn = (text, fn) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.style.cssText = 'margin-left:8px;cursor:pointer';
      b.addEventListener('click', fn);
      return b;
    };
    box.append(label, countEl, btn('Download JSON', download), btn('Clear', clear));
    document.body.appendChild(box);
  }
  if (document.body) panel(); else document.addEventListener('DOMContentLoaded', panel);

  window.__dkSgpCapture = { records, download, clear };
})();
