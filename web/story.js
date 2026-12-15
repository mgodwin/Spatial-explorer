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
const isMinor = (n) => n.t === 'step' && (MINOR.has(n.kind) || (n.kind === 'call' && !n.fx));

// lines a node occupies given open state and whether minor steps are shown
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
export function plan(story, budget, forced = {}) {
  const open = new Set();
  const all = [];
  const walk = (xs, path) => xs.forEach((n, i) => { const p = path ? `${path}.${i}` : `${i}`; n._p = p; if (n.t === 'block') { all.push(n); walk(n.children, p); } });
  walk(story, '');
  for (const b of all) if (forced[b._p] === true) open.add(b);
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

function stepHTML(n, ctx) {
  const k = n.kind;
  let main = esc(n.text);
  if (k === 'return' && n.fields?.length) {
    main = `{ ${n.fields.map((f) => `<span class="port field ${ctx.sel('field:' + f)}" data-act="consumers" data-arg="${esc(f)}" data-ports="field:${esc(f)}" title="Return field: click to reveal consumers of :${esc(f)}">${esc(f)}</span>`).join(', ')} }`;
  }
  const sub = n.sub ? `<span class="ss">${esc(n.sub)}</span>` : '';
  const cond = n.cond ? `<span class="scond" title="${esc(n.cond)}">if<b>${esc(n.cond.replace(/^if /, ''))}</b></span>` : '';
  const more = n.more?.length ? `<span class="ss">+${n.more.length}</span>` : '';
  const via = n.via ? `<span class="svia" title="via ${esc(n.via)}">${esc(shortName(n.via))}</span>` : '';
  const warn = n.warn ? `<span class="swarn" title="${esc(n.warn)}: it can run before the transaction commits, or after it rolls back.">⚠<b>${esc(n.warn)}</b></span>` : '';
  let fx = '';
  if (n.fx) {
    const parts = [
      ...n.fx.writes.slice(0, 2).map((w) => `<span class="sc k-write" title="writes ${esc(w)}">✎<b>${esc(w)}</b></span>`),
      ...n.fx.spawns.slice(0, 2).map((w) => `<span class="sc k-spawn" title="enqueues ${esc(w)}">⇢<b>${esc(w)}</b></span>`),
      ...n.fx.ext.map((w) => `<span class="sc k-ext" title="external: ${esc(w)}">⇄<b>${esc(w)}</b></span>`),
      ...(n.fx.cbs.length ? [`<span class="sc k-callback" title="fires callbacks: ${esc(n.fx.cbs.join(', '))}">↺${n.fx.cbs.length > 1 ? n.fx.cbs.length : ''}</span>`] : []),
      ...n.fx.commit.map((c) => `<span class="sc k-commit" title="after commit: ${esc(c.target || c.method)}">⤳<b>${esc(shortName(c.target || c.method))}</b></span>`),
    ];
    fx = parts.length ? `<span class="sfx">${parts.join('')}</span>` : '';
  }
  let cb = '';
  if (n.inline?.length) cb += `<span class="sc k-callback" title="fires callbacks:\n${esc(n.inline.join('\n'))}">↺${n.inline.length > 1 ? n.inline.length : ''}</span>`;
  if (n.commit?.length) cb += n.commit.map((c) => `<span class="sc k-commit" title="after commit: ${esc(c.target || c.method)}">⤳<b>${esc(shortName(c.target || c.method))}</b></span>`).join('');
  if (n.skipsCallbacks) cb += `<span class="sc k-skip" title="skips ${n.skipsCallbacks} callbacks and validations">↺̸<b>skips ${n.skipsCallbacks}</b></span>`;
  if (n.bulk) cb += '<span class="sc" title="bulk operation on a relation">∗</span>';
  const st = n.st ? ` st-${n.st}` : '';
  return `<div class="sl k-${k}${st}" ${stepAttrs(n, ctx)}><i class="sg">${GLYPH[k] || '·'}</i><span class="st">${main}</span>${sub}${more}${cond}${fx}${cb}${warn}${via}</div>`;
}

const BLOCK_LABEL = {
  txn: (n) => `transaction <span class="ss">${esc(n.label.replace(/\.transaction$/, ''))}</span>`,
  commit: () => 'after commit',
  loop: (n) => `↻ ${esc(n.label)}`,
  if: (n) => esc(n.label),
  within: (n) => `within ${esc(n.label)}`,
  rescue: (n) => `on ${esc(n.label)}`,
  helper: (n) => esc(shortName(n.label)),
};

function nodesHTML(xs, P, ctx) {
  let h = '', hidden = [];
  for (const n of xs) {
    if (!P.showMinor && isMinor(n)) { hidden.push(n); continue; }
    if (n.t !== 'block') { h += stepHTML(n, ctx); continue; }
    const isOpen = P.open.has(n);
    const st = n.st ? ` st-${n.st}` : '';
    const head = `<div class="sbh" data-act="sx" data-arg="${n._p}" data-ports="op:${n.op}${n.target ? ` sum:${esc(n.target)}` : ''}"><i class="sg">${isOpen ? '▾' : '▸'}</i><span class="st">${BLOCK_LABEL[n.kind]?.(n) ?? esc(n.label)}</span>${isOpen ? '' : `<span class="sfx">${chips(counts(n))}</span>`}</div>`;
    h += `<div class="sb b-${n.kind}${isOpen ? ' open' : ''}${st}">${head}${isOpen ? `<div class="sbc">${nodesHTML(n.children, P, ctx)}</div>` : ''}</div>`;
  }
  if (hidden.length) {
    const acc = {}; hidden.forEach((n) => counts(n, acc));
    h += `<div class="sl minor" data-act="sxminor" title="${esc(hidden.map((n) => n.text).join('\n'))}"><i class="sg">…</i><span class="ss">${hidden.length} minor step${hidden.length > 1 ? 's' : ''}</span><span class="sfx">${chips(acc)}</span></div>`;
  }
  return h;
}

export function storyHTML(story, budget, ctx) {
  const P = plan(story, budget, ctx.forced || {});
  if (ctx.forceMinor) P.showMinor = true;
  return { html: `<div class="story">${nodesHTML(story, P, ctx)}</div>`, plan: P };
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
  const walk = (xs) => xs.forEach((n) => (n.t === 'block' ? walk(n.children) : (n.kind === 'call' || n.kind === 'spawn') && n.target && out.push(n)));
  walk(story);
  return [...new Map(out.sort((a, b) => weight(b) - weight(a)).map((n) => [n.target, n])).keys()];
}
