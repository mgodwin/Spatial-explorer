// Screenshot helper: node test/shot.mjs "repo=mastodon&m=FollowService%23call" out.png [w h] [js]
// Uses the preinstalled Playwright; the server must be running on :4173.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const [query, out, w = 1600, h = 1000, script] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: +w, height: +h } });
const logs = [];
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(`http://localhost:4173/?${query}`);
await page.waitForTimeout(+(process.env.WAIT || 5000));
if (script) { await page.evaluate(script); await page.waitForTimeout(1500); }
await page.screenshot({ path: out });
if (logs.length) console.log(logs.join('\n'));
await browser.close();
