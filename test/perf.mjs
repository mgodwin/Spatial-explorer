// Interaction latency on a real repository: node test/perf.mjs REPO TARGET [out.png]
import puppeteer from 'puppeteer-core';
const [repo, target, out] = process.argv.slice(2);
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-gpu'], headless: 'new' });
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 1000 });
const logs = []; page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`)); page.on('console', (m) => m.type() === 'error' && logs.push(m.text()));
let t0 = Date.now();
await page.goto(`http://localhost:4173/#repo=${repo}`, { waitUntil: 'networkidle0', timeout: 180000 });
await page.waitForFunction('window.__ready === true', { timeout: 180000 });
const boot = Date.now() - t0;
const r = await page.evaluate(async (target) => {
  const a = window.app;
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
  const res = {};
  let t = performance.now();
  const s = await fetch(`/api/search?repo=${a.S.repo}&q=${encodeURIComponent(target)}`).then((r) => r.json());
  res.search_ms = +(performance.now() - t).toFixed(1);
  t = performance.now();
  if (target.match(/[#.]/)) await a.openMethod(target); else await a.openClass(target);
  await raf();
  res.open_ms = +(performance.now() - t).toFixed(1);
  res.visible_methods = a.G.methods.size; res.visible_boxes = a.G.boxes.size;
  await new Promise((r) => setTimeout(r, 500));
  // continuous zoom out then in: 120 frames, measure per-frame work
  const frames = [];
  const cx = 800, cy = 500;
  for (let i = 0; i < 120; i++) {
    const f0 = performance.now();
    a.zoomAt(cx, cy, i < 60 ? 0.95 : 1 / 0.95);
    await raf();
    frames.push(performance.now() - f0);
  }
  frames.sort((x, y) => x - y);
  res.zoom_frame_p50 = +frames[60].toFixed(1); res.zoom_frame_p95 = +frames[114].toFixed(1); res.zoom_frame_max = +frames[119].toFixed(1);
  // pan
  const pf = [];
  for (let i = 0; i < 60; i++) { const f0 = performance.now(); a.S.cam.x += 7; a.onCamera(); await raf(); pf.push(performance.now() - f0); }
  pf.sort((x, y) => x - y); res.pan_frame_p95 = +pf[57].toFixed(1);
  // focus change (relayout + re-render)
  const ids = [...a.G.methods.keys()];
  t = performance.now();
  a.S.focus = ids[ids.length - 1]; await a.relayout({ anchor: ids[ids.length - 1] }); await raf();
  res.refocus_ms = +(performance.now() - t).toFixed(1);
  return res;
}, target);
r.boot_ms = boot;
console.log(JSON.stringify(r));
if (out) { await new Promise((r) => setTimeout(r, 600)); await page.evaluate(() => window.app.fitAll()); await new Promise((r) => setTimeout(r, 600)); await page.screenshot({ path: out }); }
if (logs.length) console.log(logs.join('\n'));
await browser.close();
