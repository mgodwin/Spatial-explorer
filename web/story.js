// Budgeted rendering of a method's behavioral story (see server/story.js).
//
// The same story is shown at every middle zoom level; what changes is how much
// of it is open. A line budget comes from the card's size on screen. Blocks
// (helpers, transactions, branches, loops) start closed and are opened in order
// of how much behavior they hold until the budget is spent, so zooming in
// progressively unfolds the most important parts first. Minor steps (loads,
// unresolved calls, calls without effects) only appear once everything else fits;
// until then they are counted on their block, never silently dropped.

import { esc } from './highlight.js';

const BASE = { write: 5, spawn: 5, ext: 4, emit: 3, throw: 2, callback: 3, call: 1, guard: 0.6, return: 1, read: 0.4, unknown: 0.2 };
const MINOR = new Set(['read', 'unknown']);
export const GLYPH = { write: '✎', spawn: '⇢', ext: '⇄', emit: '◉', throw: '!', callback: '↺', call: '→', guard: '⤶', return: '⟵', read: '◇', unknown: '?' };

export function weight(n) {
  if (n._w != null) return n._w;
  let w;
  if (n.t === 'block') {
    w = n.children.reduce((s, c) => s + weight(c), 0) * (n.kind === 'txn' || n.kind === 'commit' ? 3 : 1);
  } else {
    w = BASE[n.kind] ?? 1;
    if (n.kind === 'call' && n.fx) w += 1.5 + n.fx.writes.length * 1.5 + n.fx.spawns.length * 2 + n.fx.ext.length * 1.5 + n.fx.commit.length;
    if (n.kind === 'call' && !n.fx) w = 0.8;
    if (n.kind === 'guard' && n.exits === 'throw') w += 1;
    if (n.commit?.length) w += 1.5;
    if (n.warn) w += 2;
  }
  return (n._w = w);
}
const isMinorBase = (n) => n.t === 'step' && (MINOR.has(n.kind) || (n.kind === 'call' && !n.fx));

// lines a node occupies given open state and whether minor steps are shown
let HIT = null;
const isMinor = (n) => isMinorBase(n) && !(HIT && HIT(n));
function lines(n, open, showMinor) {
  if (n.t !== 'block') return 1;
  if (!open.has(n)) return 1;
  return 1 + childLines(n.children, open, showMinor);
}
function childLines(xs, open, showMinor) {
  let L = 0, hidden = 0;
  for (const c of xs) { if (!showMinor && isMinor(c)) hidden++; else L += lines(c, open, showMinor); }
  return L + (hidden ? 1 : 0);
}

// Choose which blocks are open for a line budget. Returns { open, showMinor, used, full }.
export function plan(story, budget, forced = {}, hit = null) {
  const open = new Set();
  const all = [];
  const walk = (xs, path) => xs.forEach((n, i) => { const p = path ? `${path}.${i}` : `${i}`; n._p = p; if (n.t === 'block') { all.push(n); walk(n.children, p); } });
  walk(story, '');
  for (const b of all) if (forced[b._p] === true) open.add(b);
  if (hit) { const has = (n) => (n.t === 'block' ? n.children.some(has) : hit(n)); for (const b of all) if (forced[b._p] !== false && has(b)) open.add(b); }
  const parentOpen = (b) => { const p = b._p.split('.').slice(0, -1).join('.'); return !p || [...open].some((x) => x._p === p); };
  const full = (() => { const o = new Set(all); return childLines(story, o, true); })();
  let showMinor = false;
  for (;;) {
    const used = childLines(story, open, showMinor);
    const cands = all.filter((b) => !open.has(b) && forced[b._p] !== false && parentOpen(b))
      .map((b) => { open.add(b); const cost = childLines(story, open, showMinor) - used; open.delete(b); return { b, cost }; })
      .filter((c) => used + c.cost <= budget)
      .sort((x, y) => weight(y.b) / Math.max(1, y.cost) - weight(x.b) / Math.max(1, x.cost));
    if (!cands.length) break;
    open.add(cands[0].b);
  }
  if (childLines(story, open, true) <= budget) showMinor = true;
  return { open, showMinor, used: childLines(story, open, showMinor), full };
}

const shortName = (id) => (id || '').replace(/^.*?([#.][^#.]+)$/, '$1');

function counts(n, acc = {}) {
  if (n.t === 'block') n.children.forEach((c) => counts(c, acc));
  else {
    acc[n.kind] = (acc[n.kind] || 0) + 1 + (n.more?.length || 0);
    if (n.fx) { acc.write = (acc.write || 0) + n.fx.writes.length; acc.spawn = (acc.spawn || 0) + n.fx.spawns.length; acc.ext = (acc.ext || 0) + n.fx.ext.length; }
  }
  return acc;
}
function chips(acc) {
  return ['write', 'spawn', 'ext', 'callback', 'throw', 'call', 'unknown']
    .filter((k) => acc[k]).map((k) => `<span class="sc k-${k}">${GLYPH[k]}${acc[k] > 1 ? acc[k] : ''}</span>`).join('');
}

function stepAttrs(n, ctx) {
  const ports = [`op:${n.op}`];
  if (n.via && n.target) ports.push(`sum:${n.target}`);
  let act = '', arg = '';
  switch (n.kind) {
    case 'call': case 'callback': act = 'reveal'; arg = n.target || ''; break;
    case 'spawn': act = 'spawn'; arg = n.target || ''; break;
    case 'write': if (n.via) { act = 'reveal'; arg = n.via; } else { act = 'write'; arg = n.op; } break;
    case 'ext': act = 'external'; arg = n.text; break;
    case 'throw': if (!n.via) { act = 'throw'; arg = n.op; } break;
    case 'unknown': act = 'unknown'; break;
    case 'return': act = 'consumers'; arg = ''; ports.push('ret'); break;
  }
  return `data-ports="${esc(ports.join(' '))}"${act ? ` data-act="${act}" data-arg="${esc(String(arg))}"` : ''}`;
}

// ---- shapes ---------------------------------------------------------------
// The story is drawn as rectangles, not rows of text: one shape per effect,
// regions as enclosing boxes, sequence as left-to-right flow. A shape carries
// at most one short name; everything else is in its tooltip.
const lastSeg = (id) => (id || '').split(/::|#|\./).filter(Boolean).pop() || id;
const owner = (id) => (id || '').replace(/[#.][^#.]+$/, '').split('::').pop();
function shapeName(n) {
  switch (n.kind) {
    case 'write': return (n.text || '').split('.')[0];
    case 'spawn': return owner(n.target) || n.text;
    case 'ext': return n.text;
    case 'call': return n.target ? lastSeg(n.target) : n.text;
    case 'callback': return n.target ? lastSeg(n.target) : n.text;
    case 'throw': return '';
    default: return '';
  }
}
function tip(n) {
  const parts = [n.kind === 'guard' ? `${n.text} → ${n.sub}` : `${n.text}${n.sub ? `(${n.sub})` : ''}`];
  if (n.cond) parts.push(n.cond);
  if (n.more?.length) parts.push(`+ ${n.more.join(', ')}`);
  if (n.fx) {
    if (n.fx.writes.length) parts.push(`writes ${n.fx.writes.join(', ')}`);
    if (n.fx.spawns.length) parts.push(`enqueues ${n.fx.spawns.join(', ')}`);
    if (n.fx.ext.length) parts.push(`external ${n.fx.ext.join(', ')}`);
    if (n.fx.throws.length) parts.push(`may raise ${n.fx.throws.join(', ')}`);
    if (n.fx.cbs.length) parts.push(`fires ${n.fx.cbs.join(', ')}`);
    if (n.fx.commit.length) parts.push(`after commit: ${n.fx.commit.map((c) => c.target || c.method).join(', ')}`);
  }
  if (n.inline?.length) parts.push(`fires ${n.inline.join(', ')}`);
  if (n.commit?.length) parts.push(`after commit: ${n.commit.map((c) => c.target || c.method).join(', ')}`);
  if (n.skipsCallbacks) parts.push(`skips ${n.skipsCallbacks} callbacks`);
  if (n.warn) parts.push(`⚠ ${n.warn}`);
  if (n.crossed) parts.push(`↔ ${n.crossed}`);
  if (n.via) parts.push(`via ${n.via}`);
  return parts.join('\n');
}
const dots = (fx) => !fx ? '' : `<span class="fxdots">${[
  ...fx.writes.map(() => '<i class="d k-write"></i>'), ...fx.spawns.map(() => '<i class="d k-spawn"></i>'),
  ...fx.ext.map(() => '<i class="d k-ext"></i>'), ...fx.throws.map(() => '<i class="d k-throw"></i>'),
  ...(fx.cbs.length ? ['<i class="d k-callback"></i>'] : []), ...fx.commit.map(() => '<i class="d k-commit"></i>')].slice(0, 6).join('')}</span>`;

function stepHTML(n, ctx) {
  const k = n.kind;
  const st = (n.st ? ` st-${n.st}` : '') + (ctx.hit?.(n) ? ' on-trace' : '') + (n.cond ? ' cond' : '') + (n.warn ? ' warn' : '') + (n.exits === 'throw' ? ' raises' : '');
  const name = shapeName(n);
  let inner = name ? `<span class="nm">${esc(name)}</span>` : '';
  if (k === 'return') inner = (n.fields || []).map((f) => `<span class="port field ${ctx.sel('field:' + f)}" data-act="consumers" data-arg="${esc(f)}" data-ports="field:${esc(f)}" title=":${esc(f)}: click to trace this value"></span>`).join('');
  const extra = dots(n.fx) + (n.inline?.length || n.commit?.length ? `<span class="fxdots">${n.inline?.length ? '<i class="d k-callback"></i>' : ''}${(n.commit || []).map(() => '<i class="d k-commit"></i>').join('')}</span>` : '')
    + (n.skipsCallbacks ? '<span class="skip"></span>' : '') + (n.more?.length ? `<span class="cnt">${n.more.length + 1}</span>` : '');
  return `<div class="sh k-${k}${st}" ${stepAttrs(n, ctx)} title="${esc(tip(n))}">${inner}${extra}</div>`;
}

const BLOCK_TAG = { txn: 'txn', commit: 'after commit', loop: '↻', if: '◇', within: '', rescue: '!', helper: '' };
function blockTip(n) {
  if (n.kind === 'helper') return n.label;
  if (n.kind === 'txn') return n.label;
  return n.label || n.kind;
}

function nodesHTML(xs, P, ctx) {
  let h = '', hidden = [];
  const items = [];
  for (const n of xs) {
    if (!P.showMinor && isMinor(n)) { hidden.push(n); continue; }
    if (n.t !== 'block') { items.push(stepHTML(n, ctx)); continue; }
    const isOpen = P.open.has(n);
    const st = (n.st ? ` st-${n.st}` : '') + (ctx.hit && hasHit(n, ctx.hit) ? ' on-trace' : '');
    const tag = BLOCK_TAG[n.kind];
    const cap = n.kind === 'helper' ? `<span class="cap">${esc(lastSeg(n.label))}</span>` : tag ? `<span class="tag">${esc(tag)}</span>` : '';
    const body = isOpen ? `<div class="flow">${nodesHTML(n.children, P, ctx)}</div>` : `<div class="flow closed">${counts2(n)}</div>`;
    items.push(`<div class="sb b-${n.kind}${isOpen ? ' open' : ''}${st}" data-act="sx" data-arg="${n._p}" data-ports="op:${n.op}${n.target ? ` sum:${esc(n.target)}` : ''}" title="${esc(blockTip(n))}${isOpen ? '' : ' (click to open)'}">${cap}${body}</div>`);
  }
  if (hidden.length) items.push(`<div class="sh minor" data-act="sxminor" title="${esc(hidden.length + ' minor: ' + hidden.map((n) => n.text).join(', '))}"><span class="cnt">${hidden.length}</span></div>`);
  return items.join('<i class="ar"></i>');
}
const hasHit = (n, hit) => (n.t === 'block' ? n.children.some((c) => hasHit(c, hit)) : hit(n));
// a closed block shows its effects as colored squares, no text
function counts2(n) {
  const acc = counts(n);
  return ['write', 'spawn', 'ext', 'callback', 'throw', 'call', 'unknown'].filter((k) => acc[k])
    .map((k) => Array.from({ length: Math.min(acc[k], k === 'unknown' || k === 'call' ? 2 : 4) }, () => `<i class="d k-${k}"></i>`).join('')).join('');
}

export function storyHTML(story, budget, ctx) {
  HIT = ctx.hit || null;
  const P = plan(story, budget, ctx.forced || {}, ctx.hit);
  if (ctx.forceMinor) P.showMinor = true;
  return { html: `<div class="story shapes"><div class="flow">${nodesHTML(story, P, ctx)}</div></div>`, plan: P };
}

// Line count when everything is open (used to size the card).
export function fullLines(story) { return plan(story, 1e9).full; }

// Merge base and head stories for the diff view: LCS on node keys, recursively
// inside matched blocks. Unmatched head nodes are marked 'add', base nodes 'rem'.
const nkey = (n) => (n.t === 'block' ? `B|${n.kind}|${n.label}` : `S|${n.kind}|${n.text}|${n.sub || ''}|${n.cond || ''}`);
const nkeyLoose = (n) => (n.t === 'block' ? `B|${n.kind}|${n.label}` : `S|${n.kind}|${n.text}`);
export function mergeStories(a, b) {
  const ka = a.map(nkeyLoose), kb = b.map(nkeyLoose);
  const n = ka.length, m = kb.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = ka[i] === kb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  const mark = (x, st) => (x.t === 'block' ? { ...x, st, children: x.children.map((c) => mark(c, st)) } : { ...x, st });
  while (i < n || j < m) {
    if (i < n && j < m && ka[i] === kb[j]) {
      const x = a[i], y = b[j];
      if (y.t === 'block') out.push({ ...y, children: mergeStories(x.children, y.children) });
      else out.push(nkey(x) === nkey(y) ? y : { ...y, st: 'chg', was: x.sub });
      i++; j++;
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) out.push(mark(b[j++], 'add'));
    else out.push(mark(a[i++], 'rem'));
  }
  return out;
}

// Components the story reaches (calls with effects first, then async work),
// used to choose which neighbors to put on the canvas.
export function storyTargets(story) {
  const out = [];
  // only components the method hands work to: jobs it starts and calls that
  // themselves change something (getters and formatters stay inside the region)
  const walk = (xs) => xs.forEach((n) => (n.t === 'block' ? walk(n.children) : ((n.kind === 'call' && n.fx) || n.kind === 'spawn') && n.target && out.push(n)));
  walk(story);
  return [...new Map(out.sort((a, b) => weight(b) - weight(a)).map((n) => [n.target, n])).keys()];
}

// After merging, a step that disappears outside a transaction and reappears
// inside one (or the reverse) is one effect crossing the boundary, not a
// removal plus an addition. Mark both sides so the crossing reads as a move.
export function markCrossings(merged) {
  const rems = [], adds = [];
  const walk = (xs, inTxn) => xs.forEach((n) => {
    if (n.t === 'block') return walk(n.children, inTxn || n.kind === 'txn');
    if (n.st === 'rem') rems.push([n, inTxn]); else if (n.st === 'add') adds.push([n, inTxn]);
  });
  walk(merged, false);
  for (const [a, ta] of adds) {
    const hit = rems.find(([r, tr]) => r.kind === a.kind && r.text === a.text && tr !== ta && !r.crossed);
    if (!hit) continue;
    const dir = ta ? 'moved into a transaction' : 'moved out of a transaction';
    a.st = 'mov'; a.crossed = dir; hit[0].st = 'movfrom'; hit[0].crossed = dir;
  }
  return merged;
}

// ---- minimal view ---------------------------------------------------------
// A method reduced to what it changes in the world: the records it writes, the
// jobs it starts, the outside systems it talks to. Effects reached through calls
// into other components are included (that is what the call *does*). Writes
// inside a transaction sit in one box. Nothing else is drawn; no legend needed,
// because every box carries the name of the thing it touches.
export function effectsOf(story) {
  const groups = []; // [{txn: bool, items: [{kind, name, key, src, op, target}]}]
  let cur = null;
  const push = (txn, it) => {
    if (!cur || cur.txn !== txn) { cur = { txn, items: [] }; groups.push(cur); }
    if (!cur.items.some((x) => x.key === it.key)) cur.items.push(it);
  };
  const ownerName = (id) => (id || '').replace(/[#.][^#.]+$/, '').split('::').pop();
  const walk = (xs, txn) => xs.forEach((n) => {
    if (n.t === 'block') return walk(n.children, txn || n.kind === 'txn');
    const at = { src: n.src, op: n.op, via: n.via, target: n.target, st: n.st, step: n };
    if (n.kind === 'write') { const nm = (n.text || '').split('.')[0]; push(txn, { kind: 'write', name: nm, key: `w:${nm}`, ...at }); }
    else if (n.kind === 'spawn') { const nm = ownerName(n.target) || n.text; push(txn, { kind: 'spawn', name: nm, key: `s:${nm}`, ...at }); }
    else if (n.kind === 'ext') { const nm = n.mail ? 'Email' : (n.text || '').split('::')[0]; push(txn, { kind: 'ext', name: nm, key: `e:${nm}`, ...at }); }
    else if (n.kind === 'call' && n.fx) {
      for (const w of n.fx.writes) { const nm = w.split('.')[0]; push(txn, { kind: 'write', name: nm, key: `w:${nm}`, ...at, via: n.target }); }
      for (const sp of n.fx.spawns) { const nm = ownerName(sp); push(txn, { kind: 'spawn', name: nm, key: `s:${nm}`, ...at, via: n.target }); }
      for (const e of n.fx.ext) { const nm = e.split('::')[0]; push(txn, { kind: 'ext', name: nm, key: `e:${nm}`, ...at, via: n.target }); }
    }
  });
  walk(story, false);
  return groups;
}

export function effectsHTML(story, ctx) {
  const groups = effectsOf(story);
  if (!groups.length) return '<div class="fx-none"></div>';
  let shown = 0;
  const max = ctx.max || 6;
  const box = (it) => {
    const hit = ctx.hit && ctx.hit(it.step);
    const act = it.kind === 'spawn' ? `data-act="spawn" data-arg="${esc(it.target || '')}"` : it.via || it.kind === 'call' ? `data-act="reveal" data-arg="${esc(it.via || it.target || '')}"` : it.kind === 'write' ? `data-act="write" data-arg="${it.op}"` : `data-act="external" data-arg="${esc(it.name)}"`;
    const title = `${it.kind === 'write' ? 'writes' : it.kind === 'spawn' ? 'starts job' : 'talks to'} ${it.name}${it.via ? ` (via ${it.via})` : ''}`;
    return `<div class="fxb k-${it.kind}${it.st ? ` st-${it.st}` : ''}${hit ? ' on-trace' : ''}" ${act} data-ports="op:${it.op}${it.via ? ` sum:${esc(it.via)}` : ''}" title="${esc(title)}"><span class="nm">${esc(it.name)}</span></div>`;
  };
  const parts = [];
  let hidden = 0;
  for (const g of groups) {
    const items = g.items.filter(() => (shown < max ? (shown++, true) : (hidden++, false)));
    if (!items.length) continue;
    const inner = items.map(box).join('');
    parts.push(g.txn ? `<div class="fxtxn" title="database transaction">${inner}</div>` : inner);
  }
  if (hidden) parts.push(`<span class="fxmore">+${hidden}</span>`);
  return `<div class="fxrow">${parts.join('')}</div>`;
}
