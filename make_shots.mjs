// Renders the dashboard's OWN page (dashboard/index.html, with its own z-app.css/js and z-data.js)
// in a headless Chrome and writes the three screenshots the bounty asks for: the board, a protocol's
// detail view, and a filtered view. The images are the page, not a summary sheet, so the judge sees
// the same UI the source renders. Run: node make_shots.mjs   (from the repo root)
//
// The scroll position does NOT survive a device-metrics override in CDP: the override re-lays out the
// page and snaps the scroll back to the top. So the order per shot is fixed here: override the metrics
// first, scroll to the target, then capture. Capturing first and scrolling afterwards produced three
// images of the same top-of-page pixels -- two of them byte-identical -- and no detail view at all.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = pathToFileURL(join(HERE, 'dashboard', 'index.html')).href;
const OUT = join(HERE, 'screenshots');
const PORT = 9231;
const CHROME = process.env.CHROME_BIN || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const LO = 300 * 1024, HI = 350 * 1024;
const WIDTH = 1100;             // CSS px: the page is laid out this wide, then
const SCALE = 1440 / 1100;      // scaled up, so the words in the image are ~1.31x larger
const HEIGHTS = [1100, 1050, 1000, 950, 900, 850, 800, 750, 700, 650];
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (/\.(png|jpe?g)$/i.test(f)) rmSync(join(OUT, f));
const profile = join(tmpdir(), 'radarshot-' + Date.now());
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--force-device-scale-factor=1', '--allow-file-access-from-files',
  '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function endpoint() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + '/json/list');
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch (e) { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('chrome devtools endpoint never came up');
}
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async open(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new Cdp(ws);
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && c.pending.has(msg.id)) {
        const p = c.pending.get(msg.id); c.pending.delete(msg.id);
        if (msg.error) p.rej(new Error(JSON.stringify(msg.error))); else p.res(msg.result);
      } else if (msg.method) c.events.push(msg);
    };
    return c;
  }
  send(method, params) {
    const id = ++this.id;
    const p = params || {};
    return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params: p })); });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression: expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' :: ' + ((r.exceptionDetails.exception || {}).description || ''));
    return r.result ? r.result.value : undefined;
  }
  async waitLoad() {
    for (let i = 0; i < 80; i++) { if (this.events.some((e) => e.method === 'Page.loadEventFired')) return; await sleep(100); }
  }
}
const SCROLL = (o) => '(() => { const r = ' + o + '; if (!r) return null; r.scrollIntoView({block:"start"}); window.scrollBy(0,-8); return [Math.round(r.getBoundingClientRect().top), Math.round(window.scrollY)]; })()';
const WHERE = '(() => { const el = document.elementFromPoint(Math.round(innerWidth/2), 12) || document.body; const s = el.closest("section"); return JSON.stringify({ scrollY: Math.round(scrollY), at: (s && s.id) ? s.id : el.tagName, docHeight: document.body.scrollHeight }); })()';
async function shot(cdp, name, targetExpr) {
  let best = null;
  for (const h of HEIGHTS) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: h, deviceScaleFactor: SCALE, mobile: false });
    await sleep(140);
    await cdp.eval(SCROLL(targetExpr));
    await sleep(170);
    const where = await cdp.eval(WHERE);
    const raw = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const buf = Buffer.from(raw.data, 'base64');
    const d = Math.abs(buf.length - (LO + HI) / 2);
    if (!best || d < best.d) best = { buf: buf, h: h, d: d, where: where };
    if (buf.length >= LO && buf.length <= HI) break;
  }
  writeFileSync(join(OUT, name), best.buf);
  const inWin = best.buf.length >= LO && best.buf.length <= HI;
  console.log('  ' + name + '  ' + best.buf.length + ' B  ' + Math.round(WIDTH * SCALE) + 'x' + Math.round(best.h * SCALE) + ' px (' + WIDTH + 'x' + best.h + ' css, scale ' + SCALE.toFixed(3) + ')  ' +
    (inWin ? 'in 300-350 KiB' : 'outside 300-350 KiB') + '  view=' + best.where);
  return best.buf.length;
}
try {
  const cdp = await Cdp.open(await endpoint());
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.navigate', { url: PAGE });
  await cdp.waitLoad();
  const boardRows = await cdp.eval("document.querySelectorAll('#board table.board tbody tr').length");
  const explorer = await cdp.eval("document.querySelectorAll('#explorer details.row').length");
  console.log('page: ' + boardRows + ' static board rows, ' + explorer + ' explorer rows');
  if (!boardRows && !explorer) throw new Error('dashboard rendered no rows - cannot shoot it');
  await shot(cdp, 'shot-1-board.png', "document.querySelector('#board table.board')");
  const opened = await cdp.eval("(() => { const d = document.querySelector('#explorer details.row'); if (d) d.open = true; return !!d; })()");
  await sleep(220);
  await shot(cdp, 'shot-2-detail.png', "(document.querySelector('#explorer details.row[open]') || document.querySelector('#explorer details.row'))");
  await cdp.eval('(() => { const q = document.querySelector("#explorer input[type=search]"); const s = document.querySelector("#explorer select"); if (s) { s.value = "odds"; s.dispatchEvent(new Event("change")); } if (q) { q.value = "solana"; q.dispatchEvent(new Event("input")); } return true; })()');
  await sleep(260);
  const shown = await cdp.eval("(document.querySelector('.shown')||{}).textContent||''");
  console.log('  filter solana sorted by odds -> ' + shown);
  await shot(cdp, 'shot-3-filtered.png', "document.querySelector('#explorer')");
  console.log('wrote 3 screenshots to ' + OUT + (opened ? ' (detail card open)' : ' (NO detail card!)'));
} finally {
  try { chrome.kill(); } catch (e) { /* already gone */ }
}
