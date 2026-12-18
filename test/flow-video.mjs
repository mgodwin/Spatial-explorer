// Records a walkthrough of the Flow view on Mastodon: node test/flow-video.mjs out.webm
// Needs the server running on :4173 with the mastodon corpus.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // globally installed
import fs from 'node:fs';
const out = process.argv[2] || 'flow.webm';
const W = 1600, H = 1000;
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: W, height: H }, recordVideo: { dir: '/tmp/vid', size: { width: W, height: H } } });
const p = await ctx.newPage();
p.on('pageerror', (e) => console.log('pageerror', e.message));
await p.goto('http://localhost:4173/flow.html?repo=mastodon&m=FollowService%23call');
await p.addStyleTag({ content: '#fakecur{position:fixed;z-index:99;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(13,153,255,.35);border:2px solid #0d99ff;pointer-events:none;transition:transform .1s} #fakecur.down{transform:scale(.7)} #caption{position:fixed;z-index:98;left:50%;bottom:22px;transform:translateX(-50%);background:#1b1b1f;color:#fff;font:500 15px Inter,sans-serif;padding:9px 16px;border-radius:9px;box-shadow:0 8px 30px rgba(0,0,0,.25);max-width:900px;text-align:center}' });
await p.evaluate(() => { const c = document.createElement('div'); c.id = 'fakecur'; document.body.append(c); const t = document.createElement('div'); t.id = 'caption'; t.hidden = true; document.body.append(t); addEventListener('mousemove', (e) => { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px'; }); addEventListener('mousedown', () => c.classList.add('down')); addEventListener('mouseup', () => c.classList.remove('down')); });
const wait = (ms) => p.waitForTimeout(ms);
const say = (t) => p.evaluate((t) => { const c = document.getElementById('caption'); c.textContent = t; c.hidden = !t; }, t);
let mx = W / 2, my = H / 2;
async function moveTo(x, y) { const n = 18; for (let i = 1; i <= n; i++) { await p.mouse.move(mx + ((x - mx) * i) / n, my + ((y - my) * i) / n); await wait(14); } mx = x; my = y; }
async function at(sel) { const el = p.locator(sel).first(); await el.scrollIntoViewIfNeeded().catch(() => {}); const bb = await el.boundingBox(); if (!bb) throw new Error('no box ' + sel); return [bb.x + bb.width / 2, bb.y + bb.height / 2]; }
async function click(sel, { dbl = false, pause = 1400, hover } = {}) {
  if (hover) { const [hx, hy] = await at(hover); await moveTo(hx, hy); await wait(250); }
  const [x, y] = await at(sel); await moveTo(x, y); await wait(200);
  if (dbl) await p.mouse.dblclick(x, y); else await p.mouse.click(x, y);
  await wait(pause);
}
const card = (k) => `.fc[data-k="${k}"]`;
async function key(k, pause = 1200) { await p.keyboard.press(k); await wait(pause); }

await wait(3500);
await say('FollowService#call in the middle. Left: how the app gets here. Right: everything it runs.');
await wait(4200);
await say('Ways in are traced back to the roots: 38 HTTP endpoints, 8 federation activities, 5 tootctl commands, 1 schedule.');
await moveTo(150, 170); await wait(3800);
await say('Surprising roots are called out. Pin one to lay its path out on the left.');
await click('.r-row:has-text("another server sends Move")', { pause: 3600 });
await say('Esc steps back.');
await key('Escape', 1500);
await say('Each step shows what it sets off further down: records, jobs, email, HTTP, Redis.');
await moveTo(1000, 520); await wait(3500);
await say('▸ opens everything a method runs. request_follow! starts jobs: dashed lines run later.');
await click(`${card('FollowService#request_follow!')} [data-a="open"]`, { hover: card('FollowService#request_follow!'), pause: 3200 });
await say('Follow the job that talks to the other server…');
await click(`${card('ActivityPub::DeliveryWorker#perform')} [data-a="open"]`, { hover: card('ActivityPub::DeliveryWorker#perform'), pause: 2400 });
await click(`${card('ActivityPub::DeliveryWorker#perform_request')} [data-a="open"]`, { hover: card('ActivityPub::DeliveryWorker#perform_request'), pause: 2400 });
await say('…to the HTTP request itself. + adds detail to one card; zoom stays a camera.');
await click(`${card('Request#perform')} [data-a="plus"]`, { hover: card('Request#perform'), pause: 1600 });
await click(`${card('Request#perform')} [data-a="plus"]`, { hover: card('Request#perform'), pause: 2600 });
await say('</> flips any card to the real file, scrolled to the method.');
await click(`${card('Request#perform')} [data-a="code"]`, { hover: card('Request#perform'), pause: 3200 });
await say('Esc steps back, one action at a time.');
for (let i = 0; i < 5; i++) await key('Escape', 600);
await wait(1200);
await p.evaluate(() => window.flow.reveal(['FollowService#direct_follow!'])); await wait(900);
await say('Double-click any card to put it in the middle.');
await click(`${card('FollowService#direct_follow!')} .fc-name`, { dbl: true, pause: 3600 });
await say('Its line 83 calls Account#follow!, a model method in a concern. The line lands on it.');
{ const [x, y] = await at(`${card('FollowService#direct_follow!')} .st:has-text("@source_account.follow!")`); await moveTo(x, y); await wait(2600); }
await click(`${card('Account::Interactions#follow!')} [data-a="plus"]`, { hover: card('Account::Interactions#follow!'), pause: 1200 });
await click(`${card('Account::Interactions#follow!')} [data-a="plus"]`, { hover: card('Account::Interactions#follow!'), pause: 1600 });
await say('Line 47 creates a Follow. Rails then runs these callbacks and validations, in order, from your code.');
await click(`${card('Account::Interactions#follow!')} .st:has-text("Create")`, { pause: 4200 });
await say('Even the ones a concern macro adds (rate_limit), with the code that runs.');
await click('.g-row.block >> nth=0', { pause: 4200 });
await say('');
await wait(1500);
const v = p.video();
await ctx.close(); await b.close();
fs.copyFileSync(await v.path(), out);
console.log('wrote', out);
