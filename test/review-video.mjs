// Records the use-case walkthroughs: node test/review-video.mjs <pr-invite|pr-strike|ui-boost|editor|static> out.webm
// Needs the server running on :4173 with the mastodon corpus.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // globally installed
import fs from 'node:fs';
const scene = process.argv[2] || 'pr-invite';
const out = process.argv[3] || `${scene}.webm`;
const W = 1600, H = 1000;
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: W, height: H }, recordVideo: { dir: '/tmp/vid', size: { width: W, height: H } } });
const p = await ctx.newPage();
p.on('pageerror', (e) => console.log('pageerror', e.message));
const URLS = { static: 'pr=db13cc1ea&m=Admin::ModerationAction%23status_ids', editor: 'm=FollowService%23call', 'pr-invite': 'pr=048c1f099', 'pr-strike': 'pr=db13cc1ea', 'ui-boost': 'm=FollowService%23call' };
await p.goto(`http://localhost:4173/flow.html?repo=mastodon&${URLS[scene]}`);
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


async function point(sel, ms = 2600) { const [x, y] = await at(sel); await moveTo(x, y); await wait(ms); }
await p.waitForSelector('.fc.focus', { timeout: 60000 });
await wait(1500);
if (scene === 'pr-invite') {
  await say('Mentioned on PR #41458: "Fix invite uses decreasing on invitee account deletion". I don’t know this code.');
  await wait(4000);
  await say('First question: what does this change DO? Not the lines, the behavior of saving a User.');
  await point('.pr-row.add', 3200);
  await say('Before: a counter_cache added 1 to Invite.uses on create AND took 1 away on destroy. Now only the +1 remains.');
  await point('.pr-row >> nth=1', 4200);
  await say('So the fix is that deleting an account no longer gives the invite its use back. Who deletes users?');
  await point('.pr-w >> nth=1', 3800);
  await say('Second question: who creates Users, i.e. who now runs the new callback? Traced to the roots.');
  await moveTo(820, 520); await wait(3800);
  await say('Sign-up form, the API, tootctl, and two rake tasks. Expand the stack to see the hidden one.');
  await click('.fc.stack >> nth=0', { pause: 2800 });
  await say('The new callback, and the code it runs. Ready to review with real context.');
  await click('.fc.focus [data-a="code"]', { pause: 4200 });
} else if (scene === 'pr-strike') {
  await say('PR #41945 changes process_strike! in an abstract admin base class. Where can that even run from?');
  await wait(4200);
  await say('Four ways in, all real routes from config/routes: the admin moderation form and the admin API.');
  await moveTo(560, 500); await wait(4200);
  await say('It reaches here through two different subclasses. Each path is laid out separately.');
  await point('.fc[data-k*="handle_delete"]', 3600);
  await say('The method calls target_account / status_ids, which each kind defines its own way.');
  await point('.fc.focus .st:has-text("each kind")', 4000);
  await say('That is exactly what the PR is about: status_ids differs by subclass. Flip to code, changed lines are green.');
  await click('.fc.focus [data-a="code"]', { pause: 4600 });
} else if (scene === 'editor') {
  await say('The most zoomed-in card is an editor. </> shows the real file…');
  await click('.fc.focus [data-a="code"]', { pause: 1800 });
  await say('…and ✎ makes it editable, right on the canvas.');
  await click('.fc.focus [data-a="edit"]', { pause: 1500 });
  await p.evaluate(() => { const ta = document.querySelector('textarea.ed'); const i = ta.value.indexOf('    @options        ='); ta.focus(); ta.setSelectionRange(i, i); });
  await say('Add one line: start a background job.');
  await p.keyboard.type('    BootstrapTimelineWorker.perform_async(@source_account.id)\n', { delay: 28 });
  await wait(600);
  await say('⌘S saves. The repo is re-indexed and the canvas shows what the change now sets off.');
  await p.keyboard.down('Meta'); await p.keyboard.press('s'); await p.keyboard.up('Meta');
  await wait(8500);
  await say('A new job card, on a dashed “later” line from the new line, which is marked green.');
  await wait(4200);
  await say('⌘-click a call. In the same file it jumps in place, with a way back.');
  { const bb = await p.evaluate(() => { const row = [...document.querySelectorAll('.fc.focus .code .cl')].find((r) => /^\s*request_follow!/.test(r.textContent.replace(/^\d+/, ''))); row.scrollIntoView({ block: 'center' }); const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const i = n.textContent.indexOf('request_follow'); if (i >= 0) { const r = document.createRange(); r.setStart(n, i + 3); r.setEnd(n, i + 4); const b = r.getBoundingClientRect(); return [b.x, b.y + b.height / 2]; } } return null; });
    await moveTo(bb[0] + 2, bb[1]); await wait(500); await p.keyboard.down('Meta'); await p.mouse.click(bb[0] + 2, bb[1]); await p.keyboard.up('Meta'); await wait(3000); }
  await click('.backpill', { pause: 2000 });
  await say('⫽ starts a second trace beside this one. Cards in both traces are marked.');
  await click('.fc[data-k="FollowService#direct_follow!"] [data-a="split"]', { hover: '.fc[data-k="FollowService#direct_follow!"]', pause: 6500 });
  await say('');
} else if (scene === 'ui-boost') {
  await say('Starting from the UI: I see a “Boost” button and want to know what it really does.');
  await wait(3000);
  await click('#fsearch', { pause: 400 });
  await p.keyboard.type('Boost', { delay: 120 }); await wait(2600);
  await say('Words on screen → the text key → the component → the action → the API request → the controller.');
  await wait(3200);
  await click('#fresults .res >> nth=0', { pause: 3000 });
  await point('.r-ui', 4200);
  await say('The controller is the start of the chain. It hands off to ReblogService.');
  await click('.fc[data-k*="ReblogService#call"] [data-a="open"]', { hover: '.fc[data-k*="ReblogService#call"]', pause: 3800 });
  await say('Boosting starts 2 jobs right away. Those fan out to 8 kinds of job, email and push notifications later.');
  await wait(4800);
} else if (scene === 'static') {
  const go = async (m, tab) => {
    await p.evaluate(async ([m, tab]) => { flow.S.railOpen = true; flow.S.railTab = tab; await flow.focusOn(m); }, [m, tab]);
    await p.waitForFunction((m) => document.querySelector('.fc.focus')?.dataset.k === m && !/Following everything/.test(document.querySelector('#rail')?.textContent || ''), m, { timeout: 60000 });
    await wait(1400);
  };
  await p.waitForSelector('.pr-brk', { timeout: 60000 });
  await say('PR #41945 again. Now the PR box says what could break before I read a line.');
  await wait(3800);
  await point('.pr-brk', 2000);
  await say('status_ids used to return nil when a checkbox was off. Now it always returns the reported posts.');
  await point('.pr-brk .pr-bt', 4200);
  await say('Every caller now gets a value where it got nil: the delete query, the removal job, the strike email. That is the bug and the fix.');
  await point('.pr-brk .pr-row >> nth=1', 5200);
  await p.evaluate(() => { flow.S.pr = null; flow.S.rev = null; });
  await say('Side effects: the ⚡ tab lists everything FollowService can change, through every method it runs.');
  await go('FollowService#call', 'fx');
  await point('.r-sum', 4200);
  await say('Records and the exact columns set, deletes that cascade, then jobs, email and HTTP. Now or later.');
  await point('.fx-row .cols', 3600);
  await say('Click one to lay out the path that causes it.');
  await click('.fx-row:has-text("PushNotificationWorker")', { pause: 4400 });
  await say('');
  await go('TranslateStatusService#call', 'up');
  await say('A hidden choice: which translation API answers is picked at runtime. The line says what decides it.');
  await point('.fc.focus .choice', 5200);
  await say('');
  await go('ProcessLinksService#call', 'fx');
  await say('Things a rollback can’t undo: inside its database transaction, this method resolves remote links, which can publish live updates.');
  await point('.surprise', 5200);
  await say('');
  await go('ActivityPub::Activity::Block#perform', 'fx');
  await say('Gap check: when another server blocks you, this runs. The local BlockService also clears collections and notification permissions.');
  await point('.r-g.gap', 5600);
  await say('A missed step, or on purpose? The tool asks; you decide.');
  await wait(3200);
}
await say('');
await wait(1200);
const v = p.video();
await ctx.close(); await b.close();
fs.copyFileSync(await v.path(), out);
console.log('wrote', out);
