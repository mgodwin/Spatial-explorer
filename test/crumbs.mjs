import puppeteer from 'puppeteer-core';
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage(); await page.setViewport({ width: 1400, height: 900 });
const errs = []; page.on('pageerror', (e) => errs.push(e.message));
await page.goto('http://localhost:4173/#repo=mastodon&open=PostStatusService', { waitUntil: 'networkidle0' });
await new Promise((r) => setTimeout(r, 1500));
await page.evaluate(() => { document.querySelector('#panel').hidden = true; });
const pt = await page.evaluate(() => { const r = document.querySelector('[data-node="PostStatusService#call"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
await page.mouse.move(pt.x, pt.y);
for (let i = 0; i < 14; i++) {
  await page.mouse.wheel({ deltaY: i < 12 ? -100 : 0 }); await new Promise((r) => setTimeout(r, 150));
  console.log((await page.evaluate(() => `${Math.round(window.app.S.cam.z * 100)}%  ${document.querySelector('#crumbs').textContent}`)));
}
console.log(errs.join('\\n') || 'no errors');
await browser.close();
