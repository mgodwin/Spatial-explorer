// Mark's seven fidelity/zoom checks on Mastodon's MoveService, driven in a real browser.
// node test/fidelity.mjs [outdir]  -> prints PASS/FAIL per check and writes screenshots.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const out = process.argv[2] || '/tmp/fid';
fs.mkdirSync(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-gpu'], headless: 'new' });
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 900, deviceScaleFactor: 1 });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto('http://localhost:4173/#repo=mastodon&open=MoveService%23call', { waitUntil: 'networkidle0', timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 120000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(1500);
await page.evaluate(() => { const p = document.querySelector('#panel'); p.hidden = true; new MutationObserver(() => { if (!p.hidden) p.hidden = true; }).observe(p, { attributes: true }); });
const results = [];
const check = (name, ok, detail = '') => { results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const state = () => page.evaluate(() => {
  const a = window.app;
  return {
    z: a.S.cam.z, focus: a.S.focus,
    fids: Object.fromEntries([...a.G.methods.values()].map((m) => [m.id, m.fid])),
    cfids: Object.fromEntries([...a.G.boxes.values()].filter((b) => b.kind === 'concept').map((b) => [b.id, b.fid])),
    pos: Object.fromEntries([...a.G.methods.values()].map((m) => { const r = a.nodeRect(m.id); return [m.id, r && [Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h)]]; })),
    boxes: [...a.G.boxes.keys()].sort(),
  };
});
const shot = (n) => page.screenshot({ path: `${out}/${n}.png` });
const center = (id) => page.evaluate((id) => { const r = document.querySelector(`[data-node="${id}"]`).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 200) }; }, id);
const zoomTo = async (id, z) => { const c = await center(id); await page.mouse.move(c.x, c.y); await page.evaluate(({ x, y, z }) => { const a = window.app; const r = document.querySelector('#stage').getBoundingClientRect(); a.zoomAt(x - r.left, y - r.top, z / a.S.cam.z); }, { ...c, z }); await sleep(700); };

// 1. Manual: pan and pinch do not change fidelity or layout
await page.evaluate(() => window.app.setDetail('manual', 1));
await sleep(900);
const s1 = await state();
for (const z of [0.3, 1.6, 0.7, 2.4, 0.5]) { await page.evaluate((z) => { const a = window.app; a.zoomAt(500, 400, z / a.S.cam.z); }, z); await sleep(350); }
await page.evaluate(() => { const a = window.app; a.S.cam.x += 240; a.S.cam.y -= 120; a.onCamera(); });
await sleep(600);
const s1b = await state();
check('1 manual: zoom/pan keeps fidelity', JSON.stringify(s1.fids) === JSON.stringify(s1b.fids) && JSON.stringify(s1.pos) === JSON.stringify(s1b.pos), `levels ${[...new Set(Object.values(s1b.fids))]}`);

// 2. Uniform: raise the requested level for every card
await page.evaluate(() => window.app.setDetail('manual', 2));
await sleep(900);
const s2 = await state();
check('2 uniform increase', Object.values(s2.fids).every((f) => f === 2) && Object.values(s2.cfids).every((f) => f === 2), JSON.stringify(Object.values(s2.fids)));
await page.evaluate(() => window.app.fitAll()); await sleep(700); await shot('2-uniform-contract');

// 3. Focus scope: one component in detail, the rest compact
await page.evaluate(() => { const a = window.app; a.S.focus = 'MoveWorker#perform'; a.setScope('focus'); });
await sleep(900);
const s3 = await state();
const others3 = Object.entries(s3.fids).filter(([k]) => k !== 'MoveWorker#perform').map(([, v]) => v);
check('3 focus scope', s3.fids['MoveWorker#perform'] === 3 && others3.every((f) => f <= 1), `focus=${s3.fids['MoveWorker#perform']} others=${[...new Set(others3)]}`);
await page.evaluate(() => window.app.fitAll(true, ['MoveWorker#perform', 'MoveService#call', 'ActivityPub::UpdateDistributionWorker#perform'])); await sleep(900); await shot('3-focus-moveworker');

// 4. Pin two components at high fidelity for comparison
await page.evaluate(() => { const a = window.app; a.setScope('uniform'); for (const id of ['ActivityPub::UpdateDistributionWorker#perform', 'ActivityPub::MoveDistributionWorker#perform']) { const m = a.G.methods.get(id); m.fix = 5; m.pinned = true; } a.S.rescale = true; a.setDetail('manual', 1); });
await sleep(1000);
const s4 = await state();
check('4 two pinned at source, rest at purpose', s4.fids['ActivityPub::UpdateDistributionWorker#perform'] === 5 && s4.fids['ActivityPub::MoveDistributionWorker#perform'] === 5 && s4.fids['MoveService#call'] === 1);
await page.evaluate(() => window.app.fitAll(true, ['ActivityPub::UpdateDistributionWorker#perform', 'ActivityPub::MoveDistributionWorker#perform'])); await sleep(900); await shot('4-pinned-compare');

// 5. Auto: continuous zoom from architecture to implementation keeps the point under the pointer
await page.evaluate(() => { const a = window.app; for (const m of a.G.methods.values()) { m.fix = null; m.pinned = false; } a.setDetail('auto'); a.S.focus = 'MoveService#call'; a.fitAll(); });
await sleep(1500);
const levels = [];
let drift = 0;
for (let i = 0; i < 14; i++) {
  const c = await center('MoveService#call');
  const before = await page.evaluate(({ x, y }) => { const a = window.app; const r = document.querySelector('#stage').getBoundingClientRect(); const sx = x - r.left, sy = y - r.top; const nr = a.nodeRect('MoveService#call'); const wx = (sx - a.S.cam.x) / a.S.cam.z, wy = (sy - a.S.cam.y) / a.S.cam.z; return { sx, sy, fx: (wx - nr.x) / nr.w, fy: (wy - nr.y) / nr.h }; }, c);
  await page.mouse.move(c.x, c.y);
  await page.evaluate(({ sx, sy }) => window.app.zoomAt(sx, sy, 1.22), before);
  await sleep(450);
  const after = await page.evaluate(({ sx, sy }) => { const a = window.app; const nr = a.nodeRect('MoveService#call'); const wx = (sx - a.S.cam.x) / a.S.cam.z, wy = (sy - a.S.cam.y) / a.S.cam.z; return { fx: (wx - nr.x) / nr.w, fy: (wy - nr.y) / nr.h, fid: a.G.methods.get('MoveService#call').fid, z: a.S.cam.z }; }, before);
  drift = Math.max(drift, Math.abs(after.fx - before.fx));
  levels.push(`${after.z.toFixed(2)}:${after.fid}`);
  if (i === 2) await shot('5a-auto-purpose'); if (i === 6) await shot('5b-auto-contract'); if (i === 9) await shot('5c-auto-behavior'); if (i === 13) await shot('5d-auto-deep');
}
const fl = levels.map((x) => +x.split(':')[1]);
const mono = fl.every((f, i) => i === 0 || f >= fl[i - 1]);
check('5 auto: levels rise monotonically while zooming in', mono && fl.at(-1) >= 4, levels.join(' '));
check('5 auto: focal point stays under the pointer', drift < 0.08, `max drift ${(drift * 100).toFixed(1)}% of card width`);

// 6. Zoom back out: selection, position and manual expansions survive
await page.evaluate(() => { const a = window.app; a.G.methods.get('MoveWorker#perform').fix = 3; });
const s6a = await state();
for (let i = 0; i < 14; i++) { await page.evaluate(() => { const a = window.app; a.zoomAt(600, 400, 1 / 1.22); }); await sleep(250); }
await sleep(800);
const s6 = await state();
check('6 zoom out keeps selection, boxes, overrides', s6.focus === s6a.focus && JSON.stringify(s6.boxes) === JSON.stringify(s6a.boxes) && s6.fids['MoveWorker#perform'] === 3, `focus=${s6.focus} boxes=${s6.boxes.length}`);
await shot('6-zoomed-out');

// 7. AccountMigration: purpose, links, rules; expand an association on demand
await page.evaluate(() => { const a = window.app; a.G.methods.get('MoveWorker#perform').fix = null; a.setDetail('manual', 3); });
await sleep(1000);
await page.evaluate(() => window.app.fitAll(true, ['concept:AccountMigration', 'MoveService#call'])); await sleep(900);
const rows = await page.evaluate(() => [...document.querySelectorAll('[data-node="concept:AccountMigration"] .crow')].map((r) => r.dataset.arg));
const rules = await page.evaluate(() => document.querySelectorAll('[data-node="concept:AccountMigration"] .crules').length);
await shot('7-accountmigration');
check('7 AccountMigration shows links and rules', rows.length >= 2 && rules >= 1, `links=${rows.join(',')} rules=${rules}`);

console.log(results.join('\n'));
console.log(errs.length ? `page errors:\n${errs.join('\n')}` : 'no page errors');
await browser.close();
