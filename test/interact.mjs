// Drive the app like a user and report errors and frame timings.
import puppeteer from 'puppeteer-core';
const url = `http://localhost:4173/#${process.argv[2] || 'repo=mastodon'}`;
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const errs = [];
page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errs.push(m.type() + ': ' + m.text()); });
await page.goto(url, { waitUntil: 'networkidle0', timeout: 120000 });
await new Promise((r) => setTimeout(r, 1500));
const t0 = Date.now();
await page.mouse.move(700, 450);
for (let i = 0; i < 15; i++) { await page.mouse.wheel({ deltaY: -100 }); }
for (let i = 0; i < 25; i++) { await page.mouse.wheel({ deltaY: 100 }); }
const tz = Date.now() - t0;
await page.mouse.down(); await page.mouse.move(400, 300, { steps: 20 }); await page.mouse.up();
// click every visible card header once
const n = await page.$$eval('.card .hd', (els) => els.length);
for (let i = 0; i < Math.min(n, 6); i++) {
  const els = await page.$$('.card .hd'); if (!els[i]) break;
  await els[i].click().catch((e) => errs.push('click: ' + e.message));
  await new Promise((r) => setTimeout(r, 400));
}
const perf = await page.evaluate(() => new Promise((res) => { let n = 0; const t = performance.now(); const f = () => { if (++n < 30) { window.app.zoomAt(700, 450, n % 2 ? 1.05 : 0.95); requestAnimationFrame(f); } else res((performance.now() - t) / 30); }; requestAnimationFrame(f); }));
console.log(`cards ${n}, 40 wheel events ${tz} ms, avg frame during zoom ${perf.toFixed(1)} ms`);
await page.screenshot({ path: process.argv[3] || '/tmp/interact.png' });
console.log(errs.slice(0, 20).join('\n') || 'no errors');
await browser.close();
