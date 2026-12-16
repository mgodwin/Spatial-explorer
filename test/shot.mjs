// Screenshot helper: node test/shot.mjs URLHASH out.png [w h] [script]
import puppeteer from 'puppeteer-core';
const [hash, out, w = 1600, h = 1000, script] = process.argv.slice(2);
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-gpu'], headless: 'new' });
const page = await browser.newPage();
await page.setViewport({ width: +w, height: +h, deviceScaleFactor: 1 });
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(`http://localhost:4173/#${hash}`, { waitUntil: 'networkidle0', timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 120000 }).catch(() => logs.push('not ready'));
await new Promise((r) => setTimeout(r, 900));
if (script) { await page.evaluate(script); await new Promise((r) => setTimeout(r, +(process.env.WAIT || 1200))); }
await page.screenshot({ path: out });
console.log(logs.join('\n'));
await browser.close();
