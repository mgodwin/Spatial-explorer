import puppeteer from 'puppeteer-core';
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox'] });
for (const h of process.argv.slice(2)) {
  const page = await browser.newPage(); await page.setViewport({ width: 1400, height: 900 });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(`http://localhost:4173/#${h}`, { waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 2000));
  const info = await page.evaluate(() => { const ps = [...document.querySelectorAll('#edges path.e')]; return `${ps.length} paths, ${ps.filter((p) => +getComputedStyle(p).opacity > 0.2).length} visible; group opacity ${getComputedStyle(document.querySelector('#edgegroup')).opacity}; EDGES?`; });
  await page.mouse.move(700, 450); await page.mouse.wheel({ deltaY: -200 }); await new Promise((r) => setTimeout(r, 1200));
  const info2 = await page.evaluate(() => { const ps = [...document.querySelectorAll('#edges path.e')]; return `after zoom ${ps.length} paths, group opacity ${getComputedStyle(document.querySelector('#edgegroup')).opacity}`; });
  console.log(h, '|', info, '|', info2, '|', errs.join(' ; ') || 'no errors');
  await page.close();
}
await browser.close();
