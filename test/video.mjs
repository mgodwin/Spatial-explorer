// Records a narrated walkthrough: node test/video.mjs out.webm
import puppeteer from 'puppeteer-core';
const out = process.argv[2] || '/tmp/tour.webm';
const W = 1440, H = 900;
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-gpu', `--window-size=${W},${H}`], headless: 'new', defaultViewport: { width: W, height: H } });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ready = async () => { await page.waitForFunction('window.__ready === true', { timeout: 120000 }); await sleep(700); };
const caption = (t) => page.evaluate((t) => {
  let c = document.getElementById('__cap');
  if (!c) { c = document.createElement('div'); c.id = '__cap'; c.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:rgba(20,20,24,.88);color:#fff;font:500 17px Inter,system-ui,sans-serif;padding:10px 18px;border-radius:10px;z-index:99;max-width:900px;text-align:center;pointer-events:none;transition:opacity .25s'; document.body.appendChild(c); }
  c.textContent = t; c.style.opacity = t ? 1 : 0;
}, t);
// smooth zoom by `factor` about screen point (x, y)
const zoom = async (x, y, factor, ms = 1400) => { const n = Math.round(ms / 33); for (let i = 0; i < n; i++) { await page.evaluate((x, y, f) => window.app.zoomAt(x, y, f), x, y, Math.pow(factor, 1 / n)); await sleep(33); } };
const center = (sel) => page.evaluate((sel) => { const r = (document.querySelector(sel) || document.querySelector('.focus') || document.querySelector('.card')).getBoundingClientRect(); return [r.x + r.width / 2, r.y + Math.min(r.height / 2, 260)]; }, sel);
const hidePanel = () => page.evaluate(() => { const p = document.querySelector('#panel'); if (p) p.hidden = true; });

await page.goto('http://localhost:4173/#repo=shop', { waitUntil: 'networkidle0' });
await ready();
// keep the compositor producing frames while idle, so the recording keeps real time
const tick = () => page.evaluate(() => { if (document.getElementById('__tick')) return; const t = document.createElement('div'); t.id = '__tick'; t.style.cssText = 'position:fixed;right:0;bottom:0;width:2px;height:2px;z-index:99;opacity:.02;background:#000;animation:__t 1s linear infinite'; const st = document.createElement('style'); st.textContent = '@keyframes __t{from{transform:rotate(0)}to{transform:rotate(360deg)}}'; document.head.appendChild(st); document.body.appendChild(t); });
page.on('load', () => tick().catch(() => {}));
await tick();
const rec = await page.screencast({ path: out });
const t0 = Date.now();
await caption('Spatial Software Explorer: everything on the canvas is compiled from source (Prism → behavioral IR). Nothing is hand-drawn.');
await sleep(2500);
await caption('Search, then open a service');
await page.click('#search'); await page.type('#search', 'CheckoutService#call', { delay: 60 }); await sleep(900);
await page.evaluate(() => document.querySelector('#results .res')?.click()); await sleep(2200); await hidePanel();
await caption('Opening a method reveals only what it reaches: callers on the left, components and jobs it touches on the right');
await sleep(3500);
let [x, y] = await center('.card.focus');
await caption('Semantic zoom: the same method compresses to a name, a gist, then its behavior');
await zoom(x, y, 1.9, 1800); await sleep(1500);
await caption('Behavior as shapes: guard ◇, transaction box, calls with colored effect squares, the async job, return fields');
await sleep(4000);
[x, y] = await center('.card.focus');
await caption('Keep zooming: shapes give way to the exact source');
await zoom(x, y, 1.5, 1300); await sleep(1800);
await zoom(x, y, 1.6, 1300); await sleep(2200);
await caption('…and back out to the architecture');
await zoom(x, y, 1 / 6, 2200); await sleep(1500);
await page.evaluate(() => window.app.fitAll(true)); await sleep(1400);
[x, y] = await center('.card.focus');
await zoom(x, y, 2, 1200); await sleep(800);
await caption('Click the total field: the value is traced to where it is set (Order#recalculate_total) and who reads it; the rest fades');
await page.evaluate(() => window.app.traceFrom('CheckoutService#call', { field: 'total' })); await sleep(4200);
await page.keyboard.press('Escape'); await sleep(600);
await caption('Grouping is a lens. Folders (default) …');
await page.evaluate(() => window.app.fitAll(true)); await sleep(1500);
for (const [v, t] of [['context', '… execution context …'], ['transaction', '… transaction boundary: inside a transaction, after commit, background jobs. Lenses move regions, never edges.'], ['folders', '']]) {
  await page.select('#lens', v); await sleep(t ? 2600 : 1200); if (t) await caption(t);
}
await caption('Review a PR semantically: the receipt PR moves an email into a background job');
await page.goto('http://localhost:4173/#repo=shop&pr=HEAD~2..HEAD~1', { waitUntil: 'networkidle0' });
await ready(); await tick(); await sleep(2500);
await caption('Changed behavior is marked on the same stable layout. The panel lists every classified change');
await sleep(4000);
await hidePanel();
[x, y] = await center('.card.focus');
await zoom(x, y, 1.6, 1200);
await caption('Red: the synchronous receipt is gone. Green: the new job. Amber ↔: reserve! moved into a transaction');
await sleep(3500);
for (const [v, t] of [['before', 'Before'], ['after', 'After'], ['diff', 'Diff']]) {
  await page.evaluate((v) => document.querySelector(`#prview button[data-v="${v}"]`)?.click(), v); await caption(t); await sleep(1700);
}
await caption('Large repos: Mastodon (7,600 methods) indexes in ~3–4 s; opening a service takes ~50–90 ms');
await page.goto('http://localhost:4173/#repo=mastodon&open=PostStatusService%23call', { waitUntil: 'networkidle0' });
await ready(); await tick(); await hidePanel(); await sleep(2000);
[x, y] = await center('.card.focus');
await zoom(x, y, 3.2, 2000);
await caption('PostStatusService#call: helpers fold into one flow of shapes, opening by importance as you zoom');
await sleep(5000);
await caption('');
await sleep(500);
await rec.stop();
console.log('wall', (Date.now() - t0) / 1000);
await browser.close();
console.log('wrote', out);
