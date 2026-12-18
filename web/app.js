// Flow view. One method in the middle. To its right, everything of the app's own code
// that runs because of it: direct calls (solid), what the framework runs for you when a
// record is saved (dotted, from the exact line that saves), and work handed to jobs and
// mailers (dashed, "later"). To its left, how the app gets there, traced back to the
// entry points: HTTP routes, the command line, rake tasks, other servers, schedules.
//
// Zoom is only the camera. − and + change one card's detail (name, purpose, steps,
// source). </> flips a card to its real file. ▸ opens what a card runs; ◎ re-centers on
// a card and lists its ways in. Everything comes from /api/flow/*, built from the IR.

import { highlightLine, esc } from './highlight.js';

const qs = new URLSearchParams(location.search);
const S = {
  repo: qs.get('repo') || 'mastodon',
  rev: qs.get('rev') || '',
  focus: null,
  data: new Map(),       // method id -> /api/flow/node
  src: new Map(),        // file -> lines
  level: new Map(),      // card key -> 0 name | 1 purpose | 2 steps | 3 source
  prevLevel: new Map(),
  open: new Map(),       // card key -> Set of child keys shown to its right
  up: null,
  pinned: new Set(),
  upOpen: new Set(),     // trie keys expanded on the left
  upAll: new Set(),      // trie keys showing all callers, not just the top four
  railOpen: !qs.get('embed'),
  kindsOff: new Set(),
  hist: [],
  cam: { x: 0, y: 0, k: 1 },
  placed: new Map(),
  moved: new Map(),      // key -> {x, y} for cards dragged by hand     // key -> {x, y, w, h, side, depth}
};
const $ = (s) => document.querySelector(s);
const EMBED = !!qs.get('embed'); // the right side of a split
if (EMBED) document.body.classList.add('embed');
const world = $('#world'), cardsEl = $('#fcards'), svg = $('#flines'), stage = $('#stage'), rail = $('#rail');
const api = (p, params) => fetch(`/api/${p}?` + new URLSearchParams({ repo: S.repo, ...(S.rev ? { rev: S.rev } : {}), ...params })).then((r) => r.json());

const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const shortOwner = (id) => ownerOf(id).split('::').pop();
const nameOf = (t) => t.slice(ownerOf(t).length + 1);
const short = (id) => (id.startsWith('rake:') ? id : id.startsWith('col:') ? id.slice(4) : `${shortOwner(id)}${id.slice(ownerOf(id).length)}`);
const lvl = (k, d = 0) => (S.level.has(k) ? S.level.get(k) : d);
const isCheck = (e) => e.kind === 'call' && /\?$/.test(e.to) && (e.reach?.methods ?? 0) <= 3 && !e.reach?.write?.length && !e.reach?.job?.length;
const PH = (ev) => (/before|validat|validate/.test(ev) ? 'Before it is written' : /after_commit|commit|rollback/.test(ev) ? 'After the transaction commits' : 'After it is written');

// ---------------------------------------------------------------- loading
async function node(id) {
  if (!S.data.has(id)) S.data.set(id, api('flow/node', { id }).then((d) => { S.data.set(id, d); return d; }));
  return S.data.get(id);
}
const loaded = (id) => { const d = S.data.get(id); return d && !(d instanceof Promise) ? d : null; };
async function source(file) {
  if (!S.src.has(file)) S.src.set(file, fetch(`/api/source?` + new URLSearchParams({ repo: S.repo, path: file, ...(S.rev ? { rev: S.rev } : {}) })).then((r) => r.text()).then((t) => { const L = t.split('\n'); S.src.set(file, L); return L; }));
  return S.src.get(file);
}
const srcNow = (f) => { const s = S.src.get(f); return Array.isArray(s) ? s : null; };

// ---------------------------------------------------------------- history (Esc)
const snap = () => JSON.stringify({ file: S.file, focus: S.focus, open: [...S.open].map(([k, v]) => [k, [...v]]), level: [...S.level], pinned: [...S.pinned], upOpen: [...S.upOpen], upAll: [...S.upAll] });
function remember() { S.hist.push(snap()); if (S.hist.length > 80) S.hist.shift(); }
async function back() {
  const s = S.hist.pop();
  if (!s) return;
  const o = JSON.parse(s);
  const refocus = o.focus !== S.focus;
  S.open = new Map(o.open.map(([k, v]) => [k, new Set(v)]));
  S.level = new Map(o.level);
  S.pinned = new Set(o.pinned); S.upOpen = new Set(o.upOpen || []); S.upAll = new Set(o.upAll || []);
  if (!o.focus && o.file) { S.focus = null; S.up = null; return openFileCard(o.file, { keep: true }); }
  if (refocus) { S.focus = o.focus; S.file = null; S.up = await api('flow/up', { id: S.focus }); history.replaceState(null, '', `?repo=${S.repo}&m=${encodeURIComponent(S.focus)}`); }
  await render();
}

// ---------------------------------------------------------------- focus
async function focusOn(id, { keep = false } = {}) {
  if ((S.focus || S.file) && !keep) remember();
  S.focus = id; S.file = null;
  S.open = new Map(); S.level = new Map(); S.pinned = new Set(); S.upOpen = new Set(); S.upAll = new Set(); S.moved = new Map();
  history.replaceState(null, '', `?repo=${S.repo}&m=${encodeURIComponent(id)}${S.pr ? `&pr=${S.pr.sha.slice(0, 12)}` : ''}`);
  document.title = `${short(id)} · Spatial`;
  $('#fempty').hidden = true;
  const [d, up] = await Promise.all([node(id), api('flow/up', { id })]);
  if (d.error) { cardsEl.innerHTML = `<div class="fc" style="left:40px;top:40px;padding:12px">Unknown method ${esc(id)}</div>`; return; }
  S.up = up;
  S.fx = null;
  if (S.railTab === 'fx') loadFx();
  S.level.set(id, 2);
  openAll(id, d);
  // pin one path per kind of entry point, the shortest of each, so the left side starts useful
  // nothing pinned: the left side starts as the compressed tree of callers
  await render({ center: true });
}

// open every child of a method card: calls (not tiny checks), save groups, jobs
// A hidden choice: which code runs is decided at runtime. Say what decides it, on the line.
function choiceNote(es) {
  const cs = es.filter((e) => e.conf === 'choice');
  if (!cs.length) return '';
  const c = cs[0].choice, n = new Set(cs.map((e) => e.to)).size;
  const what = c.how === 'case' ? 'picked by type' : c.how === 'send' ? 'method name built at runtime' : 'strategy';
  const adapters = cs.every((e) => (loaded(e.to)?.reach || e.reach)?.http || (loaded(e.to)?.reach || e.reach)?.httpLater);
  return `<span class="choice" title="${esc(cs.map((e) => short(e.to)).join('\n'))}"><b>one of ${n}</b> · ${what}, chosen by <code>${esc(c.cond)}</code> <span class="src">${esc((c.file || '').split('/').pop())}:${c.line}</span>${adapters ? ' · each wraps an external API (adapter)' : ''}</span>`;
}
function openAll(key, d) {
  const set = S.open.get(key) || new Set();
  for (const e of d.edges) {
    const k = childKey(key, e);
    if (!k) continue;
    if (e.kind === 'call' && isCheck(e)) continue;
    if (e.conf === 'override' || e.conf === 'choice') continue;
    set.add(k);
  }
  S.open.set(key, set);
}
function childKey(parent, e) {
  if (e.kind === 'call' || (e.kind === 'later' && e.to)) return e.to;
  if (e.kind === 'later' && e.mail) return `mail:${parent}:${e.line}`;
  if (e.kind === 'implied') return `grp:${parent}:${e.at}:${e.model}`;
  return null;
}

// ---------------------------------------------------------------- tree building
// downstream: key -> [{key, edge}] ; upstream: key -> [{key, link}] (callers)
function downTree() {
  const kids = new Map(), depth = new Map([[S.focus, 0]]), extra = [];
  const order = [S.focus];
  for (let i = 0; i < order.length; i++) {
    const k = order[i];
    const set = S.open.get(k);
    if (!set?.size) continue;
    const list = [];
    for (const e of edgesOf(k)) {
      const ck = e.childKey;
      if (!ck || !set.has(ck)) continue;
      if (list.some((x) => x.key === ck)) { if (e.line !== list.find((x) => x.key === ck).edge.line) extra.push({ from: k, to: ck, edge: e }); continue; }
      if (depth.has(ck) || ck === S.focus) { extra.push({ from: k, to: ck, edge: e }); continue; }
      depth.set(ck, depth.get(k) + 1);
      list.push({ key: ck, edge: e });
      order.push(ck);
    }
    kids.set(k, list);
  }
  return { kids, depth, extra };
}
// the edges a card can open, with their child keys
function edgesOf(k) {
  if (k.startsWith('grp:')) {
    const [, parent, at, model] = /^grp:(.+):(\d+):(.+)$/.exec(k);
    const d = loaded(parent);
    return (d?.edges || []).filter((e) => e.kind === 'implied' && String(e.at) === at && e.model === model)
      .map((e) => ({ ...e, childKey: e.to || (e.block ? `blk:${e.block.file}:${e.block.line}` : null) }));
  }
  if (k.startsWith('mail:')) {
    const m = mailEdge(k);
    return (m?.candidates || []).map((c) => ({ kind: 'call', to: c, childKey: c, line: m.line }));
  }
  if (k.startsWith('blk:') || k.startsWith('rake:')) return [];
  const d = loaded(k);
  if (!d) return [];
  return d.edges.map((e) => ({ ...e, childKey: childKey(k, e) })).filter((e) => e.childKey);
}
function mailEdge(k) { const [, parent, line] = /^mail:(.+):(\d+)$/.exec(k); return loaded(parent)?.edges.find((e) => e.kind === 'later' && e.mail && String(e.line) === line); }

// Ways in, compressed: the paths from all entry points, merged into a tree that grows
// left from the focus. Each branch shows its few busiest callers; the rest fold into a
// "+N more" card, and an unexpanded branch shows a stack: how many entry points are
// behind it, of which kinds, with a few examples. Single-caller chains open on their own.
const idOfKey = (k) => (k.startsWith('u:') ? k.slice(2).split('>').pop() : k);
function trie() {
  if (S._trie?.up === S.up) return S._trie;
  const nodes = new Map(); // key -> {key, id, parent, kids:[], roots:Set, link}
  const linkOf = new Map(S.up.links.map((l) => [`${l.from}>${l.to}`, l]));
  nodes.set(S.focus, { key: S.focus, id: S.focus, kids: [], roots: new Set() });
  for (const r of S.up.roots) {
    if (S.kindsOff.has(r.label.kind)) continue;
    const p = [...r.path].reverse();
    let parent = S.focus;
    nodes.get(S.focus).roots.add(r.id);
    for (let i = 1; i < p.length; i++) {
      const key = 'u:' + p.slice(1, i + 1).join('>');
      if (!nodes.has(key)) { nodes.set(key, { key, id: p[i], parent, kids: [], roots: new Set(), link: linkOf.get(`${p[i]}>${p[i - 1]}`) }); nodes.get(parent).kids.push(key); }
      nodes.get(key).roots.add(r.id);
      parent = key;
    }
  }
  const isRoot = (k) => !nodes.get(k).kids.length;
  const hops = (k) => Math.min(...[...nodes.get(k).roots].map((r) => rootOf(r)?.hops ?? 99));
  const KR = { http: 0, federation: 1, cli: 2, scheduled: 3, rake: 4, job: 5, view: 6, unknown: 7 };
  const rank = (k) => Math.min(...[...nodes.get(k).roots].map((r) => KR[rootOf(r)?.label.kind] ?? 8));
  for (const n of nodes.values()) n.kids.sort((a, b) => rank(a) - rank(b) || isRoot(b) - isRoot(a) || hops(a) - hops(b) || nodes.get(b).roots.size - nodes.get(a).roots.size);
  S._trie = { up: S.up, nodes };
  return S._trie;
}
function upTree() {
  const kids = new Map(), depth = new Map([[S.focus, 0]]);
  if (!S.up || !S.up.roots.length) return { kids, depth };
  const { nodes } = trie();
  const open = (k) => k === S.focus || S.upOpen.has(k) || (nodes.get(k)?.kids.length === 1 && nodes.get(nodes.get(k).parent)?.kids.length === 1 && open(nodes.get(k).parent));
  const walk = (k, d) => {
    const n = nodes.get(k);
    if (!n?.kids.length) return;
    const list = [];
    if (open(k)) {
      const all = S.upAll.has(k);
      const shown = all ? n.kids : n.kids.slice(0, 4);
      // keep anything pinned visible even past the first four
      for (const c of n.kids) if (!shown.includes(c) && [...nodes.get(c).roots].some((r) => S.pinned.has(r))) shown.push(c);
      for (const c of shown) list.push({ key: c, link: nodes.get(c).link });
      const rest = n.kids.filter((c) => !shown.includes(c));
      if (rest.length) list.push({ key: `more:${k}`, stack: true, rest });
    } else list.push({ key: `stack:${k}`, stack: true });
    kids.set(k, list);
    for (const c of list) { depth.set(c.key, d + 1); if (!c.stack) walk(c.key, d + 1); }
  };
  walk(S.focus, 0);
  return { kids, depth };
}
function stackCard(k) {
  const { nodes } = trie();
  const more = k.startsWith('more:');
  const parentKey = k.slice(k.indexOf(':') + 1);
  const n = nodes.get(parentKey);
  const keys = more ? n.kids.slice(4).filter((c) => ![...nodes.get(c).roots].some((r) => S.pinned.has(r))) : [parentKey];
  const roots = [...new Set(keys.flatMap((c) => [...nodes.get(c).roots]))].map((id) => rootOf(id)).filter(Boolean);
  const kinds = {};
  for (const r of roots) kinds[r.label.kind] = (kinds[r.label.kind] || 0) + 1;
  const ex = roots.filter((r) => !r.label.weak).sort((a, b) => a.hops - b.hops).slice(0, 3);
  const title = more ? `+${keys.length} more caller${keys.length === 1 ? '' : 's'}` : `${roots.length} entry point${roots.length === 1 ? '' : 's'} behind this`;
  return `<div class="fc stack" data-k="${esc(k)}" data-a="expand"><div class="st-h">${esc(title)}</div><div class="st-kinds">${Object.entries(kinds).map(([kk, v]) => `<span class="kchip k-${kk}">${v} ${esc(KIND1S[kk] || kk)}</span>`).join('')}</div>${ex.map((r) => `<div class="st-ex"><span class="root-kind">${esc(r.label.kind)}</span> ${esc(r.label.text)}</div>`).join('')}${more ? `<div class="st-ex" style="color:var(--ink-3)">${keys.slice(0, 3).map((c) => esc(short(nodes.get(c).id))).join(', ')}${keys.length > 3 ? '…' : ''}</div>` : ''}<div class="st-go">${more ? 'show all' : 'expand'} ◂</div></div>`;
}
const KIND1S = { check: 'checks', query: 'queries', compute: 'computes', read: 'reads', serialize: 'sends out', http: 'HTTP', federation: 'federation', cli: 'CLI', rake: 'rake', scheduled: 'scheduled', job: 'job', view: 'template', unknown: 'no caller' };

// ---------------------------------------------------------------- rendering cards
const rootOf = (id) => S.up?.roots.find((r) => r.id === id);
function badge(cls, text, title = '') { return `<span class="rb ${cls}" title="${esc(title)}">${text}</span>`; }
function reachHTML(r, { compact = false } = {}) {
  if (!r) return '';
  const out = [];
  const nm = (s) => s.split('::').pop();
  if (r.write?.length) out.push(badge('db', `⛁ ${r.write.slice(0, compact ? 1 : 2).map((w) => nm(w.name)).join(', ')}${r.write.length > (compact ? 1 : 2) ? ` +${r.write.length - (compact ? 1 : 2)}` : ''}`, 'Records written: ' + r.write.map((w) => nm(w.name) + (w.later ? ' (later, in a job)' : '')).join(', ')));
  if (r.job?.length) out.push(badge('job', `⏱ ${r.job.length === 1 ? nm(r.job[0].name) : r.job.length + ' jobs'}`, 'Background jobs started: ' + r.job.map((j) => nm(j.name)).join(', ')));
  if (r.mail?.length) out.push(badge('mail', '✉ email', 'Sends email later'));
  if (r.http) out.push(badge('http', '↗ HTTP', r.httpLater ? 'Makes HTTP requests (in a background job)' : 'Makes HTTP requests'));
  if (r.redis) out.push(badge('redis', '≋ Redis', 'Reads or writes Redis'));
  if (r.callback && !compact) out.push(badge('cb', `${r.callback} callback${r.callback === 1 ? '' : 's'}`, 'Callbacks and validations that run because records are saved'));
  if (r.methods) out.push(badge(`n ${r.methods >= 40 ? 'heavy' : ''}`, `${r.methods} method${r.methods === 1 ? '' : 's'}${r.truncated ? '+' : ''}`, 'Methods of this app that can run because of this one'));
  if (r.unknown && !compact) out.push(badge('n', `${r.unknown} unresolved`, 'Calls the index could not resolve (dynamic or untyped)'));
  return out.length ? `<div class="reach">${out.join('')}</div>` : '';
}
function sigHTML(id, d, l = 1) {
  if (id.startsWith('rake:')) return `<b>${esc(id.slice(5))}</b>`;
  if (id.startsWith('col:')) { const [t, c] = id.slice(4).split('.'); return `<span class="ow">column on ${esc(t)}${d?.column?.models?.length ? ` · ${esc(d.column.models.join(', '))}` : ''}</span><span class="mn"><b>${esc(c)}</b></span>`; }
  const own = ownerOf(id), sep = id.slice(own.length, own.length + 1);
  const params = l >= 1 ? (d?.sig || '').replace(/^[^(]*/, '') : (d?.sig || '').includes('(') ? '(…)' : '';
  return `<span class="ow">${esc(own)}${sep === '.' ? ' (class method)' : ''}</span><span class="mn"><b>${esc(nameOf(id)).replace(/_/g, '_<wbr>')}</b><span class="ar">${esc(params).replace(/\[([^\]]+)\]/g, '<span class="opt">[$1]</span>')}</span></span>`;
}
// − / + walk one card through name → purpose → steps → source → editing the file.
const editable = (k) => !S.rev && !!loaded(k) && !String(k).includes(':');
const maxLevel = (k) => (editable(k) ? 4 : 3);
const levelTitle = ['name', 'purpose', 'steps', 'source', 'edit the file (⌘S saves)'];
function btns(k, { open = true } = {}) {
  const l = S.editing === k ? 4 : lvl(k);
  const set = S.open.get(k);
  return `<div class="fc-btns">
    <button data-a="minus" ${l <= 0 ? 'disabled' : ''} title="Less detail${l > 0 ? `: ${levelTitle[l - 1]}` : ''}">−</button>
    <button data-a="plus" ${l >= maxLevel(k) ? 'disabled' : ''} title="More detail${l < maxLevel(k) ? `: ${levelTitle[l + 1]}` : ''}">+</button>
    ${open ? `<button data-a="open" class="${set?.size ? 'on' : ''}" title="Open everything it runs">▸</button>` : ''}
    ${!String(k).includes(':') || k.startsWith('u:') ? `<button data-a="split" title="Trace this in a split (⌥-click a name does the same)">⫽</button>` : ''}
  </div>`;
}

function methodCard(k, side, id = k) {
  const d = loaded(id);
  const l = lvl(k);
  const root = side === 'up' ? rootOf(id) : null;
  const isJob = d?.lane === 'job' && /#perform$/.test(id);
  const chg = S.prChanged?.has(id);
  const cls = ['fc', `l${l}`, k === S.focus ? 'focus' : '', root ? `root k-${root.label.kind}` : '', isJob && side === 'down' ? 'job' : '', chg ? 'changed' : ''].join(' ');
  let h = `<div class="${cls}" data-k="${esc(k)}" data-id="${esc(id)}">`;
  h += `<div class="fc-h"><span class="fc-name" data-a="name" title="${esc(id)}">${sigHTML(id, d, l)}</span>${isJob && side === 'down' ? '<span class="fc-tag later">later</span>' : ''}${chg ? `<span class="fc-tag chg">${S.pr.changed.find((c) => c.id === id)?.added ? 'new in PR' : 'changed in PR'}</span>` : ''}${btns(k, { open: side !== 'up' || k === S.focus })}</div>`;
  if (root) h += `<div class="root-label"><span class="root-kind">${esc(root.label.kind)}</span>${esc(root.label.text)}</div>`;
  if (!d) return h + `<div class="fc-b"><span class="fc-file">loading…</span></div></div>`;
  h += '<div class="fc-b">';
  if (l >= 1 && d.doc) h += `<div class="fc-doc">${esc(d.doc)}</div>`;
  if (l >= 1) h += `<div class="fc-file">${esc(d.file)}:${d.loc[0]}${d.callers ? ` · called from ${d.callers} place${d.callers === 1 ? '' : 's'}` : ''}</div>`;
  if (k === S.focus || (side !== 'up' && l >= 1)) h += reachHTML(d.reach);
  if (l === 2) h += side === 'up' && k !== S.focus ? stepsUp(k, d) : stepsHTML(k, d);
  if (l === 3 && S.editing === k) h += editorHTML(k, d);
  else if (l === 3) h += codeHTML(k, d.file, d.loc[0], d.loc[2], side === 'up' && k !== S.focus ? [] : d.edges);
  if (l >= 2) h += footHTML(k, d);
  return h + '</div></div>';
}
function stepsUp(k, d) {
  let h = '<div class="steps">';
  const walk = (rs, depth) => { for (const r of rs) { if (r.k === 'hidden') continue; const tx = r.k === 'if' ? `<span class="kw">If</span> <span class="cd">${esc(r.cond)}</span>` : r.k === 'else' ? '<span class="kw">Otherwise</span>' : esc(r.text || r.code || r.k); h += `<div class="st" data-l="${r.lines ? r.lines.join('-') : ''}" style="padding-left:${10 + depth * 14}px"><span class="ln">${r.lines ? r.lines[0] : ''}</span><span class="tx">${tx}</span></div>`; walk(r.children || [], depth + 1); } };
  walk(d.rows, 0);
  return h + '</div>';
}
// "why?" on a step: git history of its lines, plus Claude's reading of it when credentials exist
function whyHTML(w, depth) {
  const pad = `style="margin-left:${24 + depth * 14}px"`;
  if (w.loading) return `<div class="whybox" ${pad}>Reading the history of these lines…</div>`;
  if (w.error && !w.commits) return `<div class="whybox" ${pad}>${esc(w.error)}</div>`;
  let h = `<div class="whybox" ${pad}>`;
  if (w.why) h += `<div class="w-why"><span class="ai" title="Written by Claude from the code and its history">✦</span> ${esc(w.why)} <span class="w-conf ${esc(w.confidence)}">${esc(w.confidence)}</span></div>`;
  if (w.history) h += `<div class="w-hist">${esc(w.history)}</div>`;
  if (w.error) h += `<div class="w-hist">${w.error === 'no-credentials' ? 'No Claude credentials on the server, so only the history is shown.' : esc(w.error)}</div>`;
  if (w.commits?.length) h += `<div class="w-commits">${w.commits.slice(0, 5).map((c) => `<div><code>${esc(c.sha.slice(0, 9))}</code> ${esc(c.date || '')} ${esc(c.subject)}</div>`).join('')}${w.commits.length > 5 ? `<div>+${w.commits.length - 5} more</div>` : ''}</div>`;
  else h += '<div class="w-hist">No history found for these lines.</div>';
  return h + '</div>';
}
function footHTML(k, d) {
  const unk = d.edges.filter((e) => e.kind === 'unknown');
  if (!unk.length) return '';
  let h = '<div class="fc-foot">';
  if (unk.length) h += `<div>Not resolved: ${unk.slice(0, 4).map((e) => `<code>${esc(e.label)}</code> (${e.line})`).join(', ')}${unk.length > 4 ? ` +${unk.length - 4}` : ''}</div>`;
  return h + '</div>';
}
// steps (pseudocode rows from the pane builder) with handles where something runs from them
// which edges hang off which step: exact op first, then the step's line range
function assignEdges(k, d) {
  const flat = [];
  const walk = (rs) => { for (const r of rs) { if (r.k !== 'hidden') flat.push(r); walk(r.children || []); } };
  walk(d.rows);
  const map = new Map(flat.map((r) => [r, []]));
  const left = [];
  for (const e of d.edges) {
    if (!childKey(k, e)) continue;
    const r = flat.find((x) => x.op === e.op && !['if', 'else', 'loop'].includes(x.k));
    if (r) map.get(r).push(e); else left.push(e);
  }
  const rest = [];
  for (const e of left) {
    const r = flat.find((x) => x.lines && !x.children && !['if', 'else', 'loop'].includes(x.k) && e.line >= x.lines[0] && e.line <= x.lines[1] && (e.kind !== 'call' || !map.get(x).some((y) => y.kind === 'call')));
    if (r) map.get(r).push(e); else rest.push(e);
  }
  return { map, rest };
}
function stepsHTML(k, d) {
  const iface = d.iface;
  let h = '';
  if (iface?.params?.length) h += `<div class="fc-in">in ${iface.params.map((p) => (p.endsWith('?') ? `[${esc(p.slice(0, -1))}]` : `<b>${esc(p)}</b>`)).join(', ')}</div>`;
  h += '<div class="steps">';
  const set = S.open.get(k) || new Set();
  const { map, rest: restE } = assignEdges(k, d);
  const row = (r, depth) => {
    if (r.k === 'hidden') return;
    let tx;
    if (r.k === 'if') tx = `<span class="kw">If</span> <span class="cd">${esc(r.cond)}</span>`;
    else if (r.k === 'else') tx = `<span class="kw">Otherwise</span>`;
    else if (r.k === 'guard') tx = `${esc(r.text)} <span class="cd">${esc(r.cond || '')}</span>`;
    else if (r.k === 'loop') tx = `<span class="kw">For each</span> <span class="cd">${esc(r.text || r.cond || '')}</span>`;
    else if (r.k === 'return') tx = `<span class="kw">Return</span> <span class="cd">${esc(r.text)}</span>`;
    else if (r.k === 'unknown') tx = `<span class="cd">${esc(r.text)}</span>`;
    else if (r.k === 'write' && ((map.get(r) || []).some((e) => e.kind === 'write') || d.edges.some((e) => e.kind === 'write' && e.op === r.op && e.model))) {
      const w = (map.get(r) || []).find((e) => e.kind === 'write') || d.edges.find((e) => e.kind === 'write' && e.op === r.op && e.model);
      const verb = /destroy|delete/.test(w.persist) ? 'Delete' : /create|new record|insert/.test(w.persist) ? 'Create' : /update/.test(w.persist) ? 'Update' : 'Save';
      tx = `${verb} a <b>${esc(w.model.split('::').pop())}</b> <span class="cd">${esc(w.label.length < 40 ? w.label : '')}</span>`;
    } else tx = esc(r.text || r.code || r.k);
    const es = map.get(r) || [];
    const kinds = [...new Set(es.map((e) => e.kind))];
    const keys = [...new Set(es.map((e) => childKey(k, e)))];
    const isOpen = keys.some((x) => set.has(x));
    const fx = es.find((e) => e.reach)?.reach;
    const ln = r.lines ? r.lines[0] : '';
    h += `<div class="st ${keys.length ? 'has' : ''} ${isOpen ? 'open' : ''}" data-l="${r.lines ? r.lines.join('-') : ''}" ${keys.length ? `data-a="row" data-keys="${esc(keys.join('|'))}"` : ''} style="padding-left:${10 + depth * 14}px">
      <span class="ln">${ln}</span><span class="tx">${tx}${choiceNote(es)}${es.some((e) => e.kind === 'implied') ? ` <span class="rb cb">⚡ saves ${esc(es.find((e) => e.kind === 'implied').model.split('::').pop())}</span>` : ''}${fx && (fx.write.length || fx.job.length || fx.http || fx.mail.length) ? reachHTML(fx, { compact: true }).replace('class="reach"', 'class="reach row-reach"') : ''}</span>
      ${r.id != null && r.lines && k === S.focus ? `<button class="whyb" data-a="why" data-r="${esc(r.id)}" title="Why is this here? Reads the git history of these lines">why?</button>` : ''}${keys.length ? `<span class="dot ${kinds.includes('later') ? 'later' : kinds.includes('implied') && kinds.length === 1 ? 'implied' : ''}"></span>` : ''}</div>`;
    const w = S.why?.get(`${k}|${r.id}`);
    if (w) h += whyHTML(w, depth);
    for (const c of r.children || []) row(c, depth + 1);
  };
  for (const r of d.rows) row(r, 0);
  // anything that runs but did not land on a row (e.g. a save inside a chain)
  const rest = restE.filter((e) => !(e.kind === 'call' && isCheck(e)));
  // calls on self that each subclass defines: one row per method name, listing the versions
  const ov = new Map();
  for (const e of rest.filter((x) => x.conf === 'override' || x.conf === 'choice')) { const nk = `${e.conf}:${e.name}:${e.line}`; if (!ov.has(nk)) ov.set(nk, []); ov.get(nk).push(e); }
  for (const [nk, es] of ov) {
    const name = es[0].name;
    const keys = [...new Set(es.map((e) => e.to))];
    if (es[0].conf === 'choice') { const on = keys.some((x) => set.has(x)); h += `<div class="st has ${on ? 'open' : ''}" data-l="${es[0].line}-${es[0].line}" data-a="row" data-keys="${esc(keys.join('|'))}" style="padding-left:10px"><span class="ln">${es[0].line}</span><span class="tx"><span class="cd">${esc(name)}</span> ${choiceNote(es)}</span><span class="dot"></span></div>`; continue; }
    void nk;
    const on = keys.some((x) => set.has(x));
    h += `<div class="st has ${on ? 'open' : ''}" data-l="${es[0].line}-${es[0].line}" data-a="row" data-keys="${esc(keys.join('|'))}" style="padding-left:10px"><span class="ln">${es[0].line}</span><span class="tx"><span class="cd">${esc(name)}</span> <span class="kw">· template method: each subclass defines its own:</span> ${keys.map((x) => esc(shortOwner(x))).join(', ')}</span><span class="dot"></span></div>`;
  }
  const restKeys = [...new Set(rest.filter((e) => e.conf !== 'override' && e.conf !== 'choice').map((e) => childKey(k, e)))];
  for (const ck of restKeys) {
    const e = rest.find((x) => childKey(k, x) === ck);
    const label = e.kind === 'implied' ? `Saving ${e.model.split('::').pop()} runs callbacks` : e.kind === 'later' ? `Start ${short(e.to || e.cls || '')} later` : short(e.to);
    h += `<div class="st has ${set.has(ck) ? 'open' : ''}" data-l="${e.line}-${e.line}" data-a="row" data-keys="${esc(ck)}" style="padding-left:10px"><span class="ln">${e.line}</span><span class="tx">${esc(label)}</span><span class="dot ${e.kind === 'later' ? 'later' : e.kind === 'implied' ? 'implied' : ''}"></span></div>`;
  }
  return h + '</div>';
}
function codeHTML(k, file, a, b, edges = []) {
  const L = srcNow(file);
  if (!L) { source(file).then(() => render()); return `<div class="code"><div class="cl"><span class="n"></span>loading ${esc(file)}…</div></div>`; }
  const set = S.open.get(k) || new Set();
  const byLine = new Map();
  for (const e of edges) { const ck = childKey(k, e); if (!ck || (e.kind === 'call' && isCheck(e) && !set.has(ck))) continue; (byLine.get(e.line) || byLine.set(e.line, []).get(e.line)).push(ck); }
  let h = `<div class="code" data-a="scroll" data-from="${a}">`;
  for (let i = 0; i < L.length; i++) {
    const n = i + 1, ks = [...new Set(byLine.get(n) || [])];
    const on = ks.some((x) => set.has(x));
    const pc = S.pr?.hunks.some((x) => x.file === file && x.added && n >= x.neu[0] && n <= x.neu[1]) || (S.edited?.file === file && S.edited.lines.has(n));
    h += `<div class="cl ${n >= a && n <= b ? 'in' : ''} ${pc ? 'pr' : ''} ${ks.length ? 'has' : ''} ${on ? 'open' : ''}" data-l="${n}-${n}" ${ks.length ? `data-a="row" data-keys="${esc(ks.join('|'))}"` : ''}><span class="n">${n}</span><span>${highlightLine(L[i]) || ' '}</span>${ks.length ? `<span class="mk">${on ? '●' : '▸'}</span>` : ''}</div>`;
  }
  return h + '</div>';
}
// ---------------------------------------------------------------- file card
// Clicking a file in the tree opens it like an editor: the whole file, editable, nothing
// traced. "Trace" on the card (for the method the caret is in) is how analysis starts.
const F = { defs: new Map() }; // file -> [{id, from, to}]
async function openFileCard(file, { line = null, keep = false } = {}) {
  if ((S.focus || S.file) && !keep) remember();
  S.focus = null; S.up = null; S.file = file; S.fileLine = line; S.fileText = null; S.fileDirty = false;
  S.open = new Map(); S.level = new Map();
  history.replaceState(null, '', `?repo=${S.repo}&f=${encodeURIComponent(file)}${line ? `&l=${line}` : ''}`);
  document.title = `${file.split('/').pop()} · Spatial`;
  $('#fempty').hidden = true;
  await Promise.all([source(file), F.defs.has(file) ? null : api('file', { path: file }).then((d) => F.defs.set(file, d.defs || []))]);
  await render({ center: true });
  const ta = cardsEl.querySelector('textarea.fed');
  if (ta) {
    const at = line || 1, lh = 17;
    const off = ta.value.split('\n').slice(0, at - 1).join('\n').length + (at > 1 ? 1 : 0);
    ta.focus({ preventScroll: true }); ta.setSelectionRange(off, off);
    ta.scrollTop = Math.max(0, at - 6) * lh; ta.previousElementSibling.scrollTop = ta.scrollTop;
    syncTraceBtn(ta);
  }
  renderTree();
}
const defAt = (file, line) => { const ds = F.defs.get(file) || []; let best = null; for (const d of ds) if (line >= d.from && line <= d.to && (!best || d.from >= best.from)) best = d; return best; };
function syncTraceBtn(ta) {
  const line = ta.value.slice(0, ta.selectionStart).split('\n').length;
  const d = defAt(S.file, line), b = cardsEl.querySelector('[data-a="ftrace"]');
  if (!b) return;
  b.disabled = !d || S.fileDirty;
  b.dataset.id = d?.id || '';
  b.innerHTML = d ? `Trace <code>${esc(short(d.id))}</code>` : 'Trace';
  b.title = S.fileDirty ? 'Save first: tracing reads the saved file' : d ? 'Show its callers back to the entry points, and everything it runs' : 'Put the caret inside a method to trace it';
}
function renderFileCard({ center = false } = {}) {
  const L = srcNow(S.file);
  if (S.fileText == null && L) S.fileText = L.join('\n');
  const ro = !!S.rev;
  const body = S.fileText == null ? '<div class="fc-file" style="padding:10px">loading…</div>'
    : `<div class="edw fedw"><div class="edbox"><pre class="edhl" aria-hidden="true">${edHL(S.fileText)}</pre><textarea class="fed" spellcheck="false" ${ro ? 'readonly' : ''}>${esc(S.fileText)}</textarea></div>
      <div class="ed-bar"><span>${esc(S.file)}${ro ? ' · read-only while reviewing' : ' · ⌘S saves'}${S.fileDirty ? ' · <b>unsaved</b>' : ''}</span>${ro ? '' : `<button data-a="fsave" ${S.fileDirty ? '' : 'disabled'}>Save</button>`}</div></div>`;
  cardsEl.innerHTML = `<div class="fc filecard focus" data-k="file:${esc(S.file)}"><div class="fc-h"><span class="fc-name"><span class="ow">${esc(S.file.split('/').slice(0, -1).join('/'))}</span><span class="mn"><b>${esc(S.file.split('/').pop())}</b></span></span><div class="fc-btns"><button class="ftrace" data-a="ftrace" disabled>Trace</button></div></div><div class="fc-b">${body}</div></div>`;
  svg.innerHTML = '';
  const fk = `file:${S.file}`, fp = S.moved.get(fk) || { x: 0, y: 0 };
  S.placed = new Map([[fk, fp]]);
  { const c = cardsEl.firstElementChild; c.style.left = fp.x + 'px'; c.style.top = fp.y + 'px'; }
  S.lines = null; // nothing is traced in a file card
  renderRail();
  if (center) { S.cam = { x: 40, y: 24, k: 1 }; applyCam(); }
  const ta = cardsEl.querySelector('textarea.fed'); if (ta) syncTraceBtn(ta);
}
async function saveFile() {
  if (!S.file || !S.fileDirty) return;
  toast('Saving and re-indexing…', 20000);
  const r = await fetch(`/api/flow/save?repo=${S.repo}`, { method: 'POST', body: JSON.stringify({ file: S.file, text: S.fileText }) }).then((x) => x.json());
  if (r.error) { toast(esc(r.error)); return; }
  S.fileDirty = false; S.data = new Map(); S.src.delete(S.file);
  const d = await api('file', { path: S.file }); F.defs.set(S.file, d.defs || []); T.methods.set(S.file, d.methods || []);
  toast(`Saved · re-indexed in ${(r.ms / 1000).toFixed(1)} s.`, 3000);
  const ta = cardsEl.querySelector('textarea.fed');
  const bar = cardsEl.querySelector('.fedw .ed-bar span'); if (bar) bar.innerHTML = `${esc(S.file)} · ⌘S saves`;
  cardsEl.querySelector('[data-a="fsave"]')?.setAttribute('disabled', '');
  if (ta) syncTraceBtn(ta);
  renderTree();
}
cardsEl.addEventListener('input', (e) => {
  if (!e.target.classList.contains('fed')) return;
  S.fileText = e.target.value;
  if (!S.fileDirty) { S.fileDirty = true; const bar = cardsEl.querySelector('.fedw .ed-bar span'); if (bar) bar.innerHTML += ' · <b>unsaved</b>'; cardsEl.querySelector('[data-a="fsave"]')?.removeAttribute('disabled'); }
  const hl = e.target.previousElementSibling; hl.innerHTML = edHL(S.fileText); hl.scrollTop = e.target.scrollTop; hl.scrollLeft = e.target.scrollLeft;
  syncTraceBtn(e.target);
});
for (const ev of ['keyup', 'click']) cardsEl.addEventListener(ev, (e) => { if (e.target.classList?.contains('fed')) syncTraceBtn(e.target); });
cardsEl.addEventListener('scroll', (e) => { if (e.target.classList?.contains('fed')) { const hl = e.target.previousElementSibling; hl.scrollTop = e.target.scrollTop; hl.scrollLeft = e.target.scrollLeft; } }, true);
cardsEl.addEventListener('keydown', (e) => {
  if (!e.target.classList?.contains('fed')) return;
  e.stopPropagation(); // typing in the editor is not a canvas shortcut
  if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); saveFile(); }
  if (e.key === 'Escape') e.target.blur();
  if (e.key === 'Tab') { e.preventDefault(); const t = e.target, a = t.selectionStart; t.setRangeText('  ', a, t.selectionEnd, 'end'); t.dispatchEvent(new Event('input', { bubbles: true })); }
});

// ---------------------------------------------------------------- editor card
// The most zoomed-in card is an editor on the real file. Save writes it, the server
// re-indexes, and the canvas redraws with what the change now sets off.
function editorHTML(k, d) {
  if (S.edText == null) S.edText = (srcNow(d.file) || []).join('\n');
  return `<div class="edw"><div class="edbox"><pre class="edhl" aria-hidden="true">${edHL(S.edText)}</pre><textarea class="ed" spellcheck="false" data-k="${esc(k)}" data-from="${d.loc[0]}">${esc(S.edText)}</textarea></div><div class="ed-bar"><span>${esc(d.file)} · ⌘S saves · Esc cancels</span><button data-a="save">Save</button></div></div>`;
}
const edHL = (t) => t.split('\n').map((l, i) => `<div><span class="n">${i + 1}</span>${highlightLine(l) || ' '}</div>`).join('') + '<div> </div>';
function toast(html, ms = 6000) {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.append(t); }
  t.innerHTML = html; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, ms);
}
const reachSet = (r) => new Set([...(r?.write || []).map((w) => `record ${w.name}`), ...(r?.job || []).map((j) => `job ${j.name}`), ...(r?.mail || []).map((m) => `email ${m.name}`), ...(r?.http ? ['HTTP'] : [])]);
async function saveEdit() {
  const k = S.editing; if (!k) return;
  const d = loaded(k);
  const before = reachSet(loaded(S.focus)?.reach), beforeN = loaded(S.focus)?.reach?.methods;
  const oldLines = srcNow(d.file) || [];
  const keysBefore = new Set((d.edges || []).map((e) => childKey(k, e)).filter(Boolean));
  toast('Saving and re-indexing…', 20000);
  const r = await fetch(`/api/flow/save?repo=${S.repo}`, { method: 'POST', body: JSON.stringify({ file: d.file, text: S.edText }) }).then((x) => x.json());
  if (r.error) { toast(esc(r.error)); return; }
  { // mark the lines this save changed (a plain LCS-free check: lines not in the old file, by position window)
    const nl = S.edText.split('\n'), olds = new Map(); for (const x of oldLines) olds.set(x, (olds.get(x) || 0) + 1);
    const ch = new Set(); nl.forEach((x, i) => { if (olds.get(x)) olds.set(x, olds.get(x) - 1); else ch.add(i + 1); });
    S.edited = { file: d.file, lines: ch };
  }
  S.editing = null; S.edText = null;
  S.data = new Map(); S.src = new Map();
  S.up = await api('flow/up', { id: S.focus });
  await node(S.focus);
  for (const kk of S.placed.keys()) if (!/^(grp|blk|mail|rake|stack|more|u):/.test(kk)) await node(kk).catch(() => {});
  // what the edit added to this card opens right away, so the change shows on the canvas
  const nd = await node(k);
  const added = (nd.edges || []).map((e) => childKey(k, e)).filter((x) => x && !keysBefore.has(x));
  if (added.length) { const set = S.open.get(k) || new Set(); for (const x of added) set.add(x); S.open.set(k, set); }
  for (const x of added) if (!x.includes(':')) await node(x).catch(() => {});
  const placed0 = new Set(S.placed.keys());
  await render();
  const freshK = [...S.placed.keys()].filter((x) => !placed0.has(x)); flash(freshK); if (freshK.length) reveal([k, ...freshK]);
  const after = reachSet(loaded(S.focus)?.reach), afterN = loaded(S.focus)?.reach?.methods;
  const add = [...after].filter((x) => !before.has(x)), del = [...before].filter((x) => !after.has(x));
  toast(`Saved · re-indexed in ${(r.ms / 1000).toFixed(1)} s. ${short(S.focus)} now ${add.length || del.length ? `${add.map((x) => `<b class="add">+ ${esc(x)}</b>`).join(' ')} ${del.map((x) => `<b class="del">− ${esc(x)}</b>`).join(' ')}` : 'sets off the same records, jobs and email'}${afterN !== beforeN ? ` · ${beforeN} → ${afterN} methods` : ''}.`, 9000);
}
cardsEl.addEventListener('input', (e) => {
  if (!e.target.classList.contains('ed')) return;
  S.edText = e.target.value;
  const hl = e.target.previousElementSibling; hl.innerHTML = edHL(S.edText); hl.scrollTop = e.target.scrollTop; hl.scrollLeft = e.target.scrollLeft;
});
cardsEl.addEventListener('scroll', (e) => { if (e.target.classList?.contains('ed')) { const hl = e.target.previousElementSibling; hl.scrollTop = e.target.scrollTop; hl.scrollLeft = e.target.scrollLeft; } }, true);
cardsEl.addEventListener('keydown', (e) => {
  if (!e.target.classList?.contains('ed')) return;
  if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); saveEdit(); }
  if (e.key === 'Escape') { e.stopPropagation(); S.editing = null; S.edText = null; render(); }
  if (e.key === 'Tab') { e.preventDefault(); const t = e.target, a = t.selectionStart; t.setRangeText('  ', a, t.selectionEnd, 'end'); S.edText = t.value; }
});
// ⌘-click a name in code view: open the one thing that name calls (go to definition)
function wordAt(x, y) {
  const r = document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null;
  const n = r?.startContainer; if (!n || n.nodeType !== 3) return null;
  const t = n.textContent; let a = r.startOffset, b = a;
  while (a > 0 && /[\w?!]/.test(t[a - 1])) a--;
  while (b < t.length && /[\w?!]/.test(t[b])) b++;
  return t.slice(a, b) || null;
}
// ---------------------------------------------------------------- split
// A second trace beside this one. Cards that appear in both get a matching marker, and
// hovering one lights up the other: that's where the two questions meet.
function openSplit(id) {
  if (EMBED) return parent.flow?.openSplit(id);
  let sp = document.getElementById('split');
  const src = `/?repo=${S.repo}&m=${encodeURIComponent(id)}&embed=1${S.rev ? `&rev=${S.rev}` : ''}${S.pr ? `&pr=${S.pr.sha.slice(0, 12)}` : ''}`;
  if (!sp) {
    sp = document.createElement('div'); sp.id = 'split';
    sp.innerHTML = `<div class="sp-h"><span>Second trace</span><button title="Close the split">×</button></div><iframe></iframe>`;
    sp.querySelector('button').onclick = closeSplit;
    document.body.append(sp);
    document.body.classList.add('split-open');
    S.railOpen = false; renderRail(); // room for two traces
  }
  sp.querySelector('iframe').src = src;
  requestAnimationFrame(() => requestAnimationFrame(() => fit()));
}
function closeSplit() { document.getElementById('split')?.remove(); document.body.classList.remove('split-open'); syncShared(); fit(); }
const idsOnCanvas = (doc) => new Set([...doc.querySelectorAll('#fcards .fc[data-id]')].map((c) => c.dataset.id));
function syncShared() {
  const host = EMBED ? parent : window;
  const other = EMBED ? parent.document : document.querySelector('#split iframe')?.contentDocument;
  const mark = (doc, shared) => doc.querySelectorAll('#fcards .fc[data-id]').forEach((c) => c.classList.toggle('shared', shared.has(c.dataset.id)));
  if (!other || !other.querySelector('#fcards')) { mark(document, new Set()); return; }
  const a = idsOnCanvas(document), b = idsOnCanvas(other);
  const shared = new Set([...a].filter((x) => b.has(x)));
  mark(document, shared); mark(other, shared);
  void host;
}
cardsEl.addEventListener('mouseover', (e) => {
  const c = e.target.closest('.fc.shared'); if (!c) return;
  const other = EMBED ? parent.document : document.querySelector('#split iframe')?.contentDocument;
  other?.querySelectorAll('.fc.twin').forEach((x) => x.classList.remove('twin'));
  other?.querySelectorAll(`#fcards .fc[data-id="${CSS.escape(c.dataset.id)}"]`).forEach((x) => x.classList.add('twin'));
});
cardsEl.addEventListener('mouseout', (e) => {
  if (!e.target.closest('.fc.shared')) return;
  const other = EMBED ? parent.document : document.querySelector('#split iframe')?.contentDocument;
  other?.querySelectorAll('.fc.twin').forEach((x) => x.classList.remove('twin'));
});
function groupCard(k) {
  const [, parent, at, model] = /^grp:(.+):(\d+):(.+)$/.exec(k);
  const es = edgesOf(k);
  const d = loaded(parent);
  const persist = d?.edges.find((e) => e.kind === 'write' && String(e.line) === at)?.persist || es[0]?.persist || 'save';
  const set = S.open.get(k) || new Set();
  const creates = /create|insert|new/.test(persist);
  let h = `<div class="fc group" data-k="${esc(k)}"><div class="g-h">${creates ? 'Creating' : 'Saving'} a ${esc(model.split('::').pop())} at line ${at} also runs<span class="sub"><code>${esc(persist)}</code> · ${creates ? 'create' : 'update'} callbacks and validations, in the order Rails runs them. The framework code in between is hidden.</span></div>`;
  let ph = null;
  for (const e of es) {
    const p = PH(e.event);
    if (p !== ph) { h += `<div class="g-ph">${p}</div>`; ph = p; }
    const ck = e.childKey;
    const r = e.to ? loaded(e.to)?.reach || e.reach : null;
    const isBlock = !e.to;
    if (e.note) { h += `<div class="g-row block note"><span class="nm">${esc(e.label)}</span><span class="src">${esc((e.declFile || '').split('/').pop())}:${e.declLine}</span></div>`; continue; }
    h += `<div class="g-row ${isBlock ? 'block' : ''} ${set.has(ck) ? 'open' : ''}" data-a="row" data-keys="${esc(ck)}" data-l="g${esc(ck)}"><span class="nm">${isBlock ? esc(e.label) : esc(e.label.startsWith('valid') ? e.label : nameOf(e.to))}</span>${e.cond ? `<span class="cond">${esc(e.cond)}</span>` : ''}${r && (r.write?.length || r.job?.length || r.http || r.redis) ? reachHTML(r, { compact: true }) : ''}<span class="src">${esc((e.declFile || '').split('/').pop())}:${e.declLine}</span></div>`;
  }
  return h + '<div style="height:6px"></div></div>';
}
function blockCard(k) {
  const [, file, line] = /^blk:(.+):(\d+)$/.exec(k);
  const L = srcNow(file);
  let end = +line;
  if (L) { const ind = L[+line - 1].search(/\S/); for (let i = +line; i < L.length; i++) if (L[i].search(/\S/) === ind && /^\s*end\b/.test(L[i])) { end = i + 1; break; } }
  return `<div class="fc l3" data-k="${esc(k)}"><div class="fc-h"><span class="fc-name"><span class="ow">block in </span><b>${esc(file.split('/').pop())}</b><span class="ar">:${line}</span></span></div><div class="fc-b"><div class="fc-doc">Defined by a class macro, so it has no method name. This is the code that runs.</div>${codeHTML(k, file, +line, end)}</div></div>`;
}
function mailCard(k) {
  const m = mailEdge(k);
  const set = S.open.get(k) || new Set();
  return `<div class="fc job l1" data-k="${esc(k)}"><div class="fc-h"><span class="fc-name"><b>${esc(m?.cls || 'Mailer')}</b><span class="ar">.?</span></span><span class="fc-tag later">later</span></div><div class="fc-b"><div class="fc-doc">Sends an email later (<code>deliver_later</code>). Which email is picked at runtime, so here are the ones it can be:</div><div class="chips">${(m?.candidates || []).map((c) => `<span class="chip" data-a="row" data-keys="${esc(c)}" style="${set.has(c) ? 'border-color:var(--select)' : ''}">${esc(nameOf(c))}</span>`).join('')}</div></div></div>`;
}
function rakeCard(k, key = k) {
  const t = S.up?.tasks?.[k];
  const root = rootOf(k);
  return `<div class="fc l1 root k-rake" data-k="${esc(key)}"><div class="fc-h"><span class="fc-name"><b>${esc(k.slice(5))}</b></span></div><div class="root-label"><span class="root-kind">rake</span>${esc(root?.label.text || k)}</div><div class="fc-b"><div class="fc-file">${esc(t?.file || '')}:${t?.line || ''}</div></div></div>`;
}
function cardHTML(k, side) {
  if (k.startsWith('stack:') || k.startsWith('more:')) return stackCard(k);
  if (k.startsWith('u:')) { const id = idOfKey(k); return id.startsWith('rake:') ? rakeCard(id, k) : methodCard(k, side, id); }
  if (k.startsWith('grp:')) return groupCard(k);
  if (k.startsWith('blk:')) return blockCard(k);
  if (k.startsWith('mail:')) return mailCard(k);
  if (k.startsWith('rake:')) return rakeCard(k);
  return methodCard(k, side);
}

// ---------------------------------------------------------------- layout + draw
const GAP_X = 110, GAP_Y = 14;
async function render({ center = false } = {}) {
  if (S.file && !S.focus) return renderFileCard({ center });
  const down = downTree(), up = upTree();
  // load what is visible
  const need = [...new Set([...down.depth.keys(), ...up.depth.keys()].map(idOfKey))].filter((k) => !/^(grp|blk|mail|rake|stack|more):/.test(k) && !loaded(k));
  for (const k of [...down.depth.keys()]) if (k.startsWith('blk:')) source(k.split(':')[1]);
  if (need.length) Promise.all(need.map(node)).then(() => render());
  const sideOf = new Map();
  for (const k of up.depth.keys()) sideOf.set(k, 'up');
  for (const k of down.depth.keys()) sideOf.set(k, 'down');
  const keys = [...new Set([...down.depth.keys(), ...up.depth.keys()])];
  cardsEl.innerHTML = keys.map((k) => cardHTML(k, sideOf.get(k))).join('');
  const el = new Map([...cardsEl.children].map((c) => [c.dataset.k, c]));
  const size = new Map(keys.map((k) => [k, { w: el.get(k).offsetWidth, h: el.get(k).offsetHeight }]));
  // columns
  const colX = (tree, dir) => {
    const maxW = new Map();
    for (const [k, d] of tree.depth) maxW.set(d, Math.max(maxW.get(d) || 0, size.get(k).w));
    const xs = new Map([[0, 0]]);
    for (let d = 1; maxW.has(d); d++) xs.set(d, dir > 0 ? xs.get(d - 1) + maxW.get(d - 1) + GAP_X : xs.get(d - 1) - GAP_X - maxW.get(d));
    return xs;
  };
  const xd = colX(down, 1), xu = colX(up, -1);
  // Each column is stacked on its own: a card sits level with its parent when there is room,
  // otherwise just below the card above it. Opening a card adds cards to the next column and
  // never moves the cards already in its own column.
  const pos = new Map();
  const columns = (tree, xs, roots) => {
    let level = roots;
    for (let d = tree.depth.get(roots[0]?.key) ?? 1; level.length; d++) {
      let bottom = -Infinity;
      const next = [];
      for (const { key, want } of level) {
        if (pos.has(key)) continue;
        const y = Math.max(want, bottom + GAP_Y);
        pos.set(key, { x: xs.get(tree.depth.get(key)), y });
        bottom = y + size.get(key).h;
        let cy = y;
        for (const c of tree.kids.get(key) || []) { next.push({ key: c.key, want: cy }); cy += size.get(c.key).h + GAP_Y; }
      }
      level = next;
    }
  };
  pos.set(S.focus, { x: 0, y: 0 });
  { let cy = 0; columns(down, xd, (down.kids.get(S.focus) || []).map((c) => { const r = { key: c.key, want: cy }; cy += size.get(c.key).h + GAP_Y; return r; })); }
  // upstream: the first column centered on the focus card, then the same stacking leftwards
  const ups = up.kids.get(S.focus) || [];
  const upH = ups.reduce((t, c) => t + size.get(c.key).h + GAP_Y, -GAP_Y);
  { let cy = Math.min(0, -(upH - size.get(S.focus).h) / 2); columns(up, xu, ups.map((c) => { const r = { key: c.key, want: cy }; cy += size.get(c.key).h + GAP_Y; return r; })); }
  for (const [k, p] of S.moved) if (pos.has(k)) pos.set(k, { ...pos.get(k), x: p.x, y: p.y }); // cards someone dragged stay where they were put
  for (const [k, p] of pos) { const c = el.get(k); c.style.left = p.x + 'px'; c.style.top = p.y + 'px'; }
  S.placed = pos;
  // keep code windows scrolled to their method
  for (const c of cardsEl.querySelectorAll('.code[data-from]')) {
    const st = S.scroll?.get(c.closest('.fc').dataset.k);
    const ed = S.edited && !S.edited.shown && c.querySelector('.cl.pr');
    const row = ed || c.querySelector(`[data-l="${c.dataset.from}-${c.dataset.from}"]`);
    c.scrollTop = ed ? Math.max(0, ed.offsetTop - 60) : st ?? Math.max(0, (row?.offsetTop || 0) - 40);
    if (ed) S.edited.shown = true;
  }
  S.lines = { down, up };
  drawLines();
  renderRail();
  if (center) { fit(); revealInTree(S.focus); } else renderTree();
  syncShared();
}

function anchor(cardKey, line, sideRight = true, rowKey = null) {
  const c = cardsEl.querySelector(`.fc[data-k="${CSS.escape(cardKey)}"]`);
  if (!c) return null;
  const wr = world.getBoundingClientRect(), k = S.cam.k;
  const cr = c.getBoundingClientRect();
  const x = ((sideRight ? cr.right : cr.left) - wr.left) / k;
  let row = null;
  if (rowKey) row = c.querySelector(`[data-l="g${CSS.escape(rowKey)}"]`);
  if (!row && line != null) row = [...c.querySelectorAll('[data-l]')].find((r) => { const [a, b] = r.dataset.l.split('-').map(Number); return line >= a && line <= b; });
  if (row) {
    const rr = row.getBoundingClientRect();
    let y = (rr.top + rr.height / 2 - wr.top) / k;
    const scroller = row.closest('.code');
    if (scroller) { const sr = scroller.getBoundingClientRect(); y = Math.min(Math.max(y, (sr.top - wr.top) / k + 4), (sr.bottom - wr.top) / k - 4); }
    return { x, y, row: true };
  }
  return { x, y: (cr.top - wr.top) / k + 15, row: false };
}
function drawLines() {
  if (!S.lines) return;
  const { down, up } = S.lines;
  let h = '';
  const path = (a, b, cls, label) => {
    const dx = Math.max(40, (b.x - a.x) / 2);
    h += `<path class="${cls}" d="M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}"/>`;
    if (label) { const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2; h += `<rect class="lab" x="${mx - label.length * 3 - 4}" y="${my - 7}" width="${label.length * 6 + 8}" height="13" rx="3"/><text x="${mx - label.length * 3}" y="${my + 3}" class="${cls === 'later' ? '' : 'ln'}">${esc(label)}</text>`; }
  };
  const target = (k) => anchor(k, null, false);
  const draw = (from, to, e) => {
    const a = anchor(from, e.line ?? e.at, true, from.startsWith('grp:') ? to : null), b = target(to);
    if (!a || !b) return;
    const kind = e.kind === 'later' ? 'later' : e.kind === 'implied' ? 'implied' : 'call';
    const label = kind === 'later' ? 'later' : !a.row && e.line ? `line ${e.line}` : '';
    path(a, b, kind, label);
  };
  for (const [k, cs] of down.kids) for (const c of cs) draw(k, c.key, k.startsWith('grp:') ? { kind: 'call', line: null } : c.edge);
  for (const x of down.extra) draw(x.from, x.to, x.edge);
  for (const [callee, cs] of up.kids) for (const c of cs) {
    if (c.stack) { const a = anchor(c.key, null, true), b = target(callee); if (a && b) path({ x: a.x, y: a.y + 10 }, b, 'stackl', ''); continue; }
    if (!c.link) continue;
    const a = anchor(c.key, c.link.line, true), b = target(callee);
    if (!a || !b) continue;
    const kind = c.link.kind === 'later' ? 'later' : c.link.kind === 'implied' ? 'implied' : 'call';
    path(a, b, kind, kind === 'later' ? 'later' : kind === 'implied' ? `saves ${String(c.link.model || '').split('::').pop()}` : !a.row && c.link.line ? `line ${c.link.line}` : '');
  }
  svg.innerHTML = h;
}

// ---------------------------------------------------------------- camera
function applyCam(smooth = false) {
  world.style.transition = smooth ? 'transform .5s cubic-bezier(.2,.7,.2,1)' : '';
  world.style.transform = `translate(${S.cam.x}px,${S.cam.y}px) scale(${S.cam.k})`;
  if (smooth) setTimeout(() => { world.style.transition = ''; drawLines(); }, 520);
}
// bring newly opened cards into view without changing zoom
function reveal(keys) {
  const ps = keys.map((k) => [k, S.placed.get(k)]).filter(([, p]) => p);
  if (!ps.length) return;
  const r = stage.getBoundingClientRect(), k = S.cam.k;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [key, p] of ps) { const c = cardsEl.querySelector(`.fc[data-k="${CSS.escape(key)}"]`); x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + (c?.offsetWidth || 300)); y1 = Math.max(y1, p.y + Math.min(c?.offsetHeight || 200, 500)); }
  let { x, y } = S.cam;
  if (x + x1 * k > r.width - 30) x = r.width - 30 - x1 * k;
  if (x + x0 * k < 30) x = 30 - x0 * k;
  if (y + y1 * k > r.height - 30) y = r.height - 30 - y1 * k;
  if (y + y0 * k < 30) y = 30 - y0 * k;
  if (x !== S.cam.x || y !== S.cam.y) { S.cam.x = x; S.cam.y = y; applyCam(true); }
}
function centerOn(k) {
  const p = S.placed.get(k);
  if (!p) return;
  const r = stage.getBoundingClientRect();
  S.cam.x = r.width * 0.5 - (p.x + 200) * S.cam.k;
  S.cam.y = Math.max(60, r.height * 0.18) - p.y * S.cam.k;
  applyCam();
}
function fit() {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of cardsEl.children) { const x = c.offsetLeft, y = c.offsetTop; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + c.offsetWidth); y1 = Math.max(y1, y + c.offsetHeight); }
  const r0 = stage.getBoundingClientRect();
  // the rail covers the left of the stage: fit into what is visible
  const L = 0; // the stage already starts right of the rail
  const r = { width: r0.width - L, height: r0.height };
  S.cam.k = Math.max(0.78, Math.min(1, (r.width - 80) / (x1 - x0), (r.height - 80) / (y1 - y0)));
  const p = S.placed.get(S.focus);
  // fit if it all fits; otherwise keep the focus card in view, biased so the right side shows
  const cx = (x1 - x0) * S.cam.k < r.width - 80 ? (x0 + x1) / 2 : p.x + 200;
  S.cam.x = L + r.width / 2 - cx * S.cam.k;
  if (p) { const fr = S.cam.x + (p.x + 420) * S.cam.k; if (fr > r0.width - 20) S.cam.x -= fr - (r0.width - 20); }
  S.cam.y = (y1 - y0) * S.cam.k < r.height - 80 ? r.height / 2 - ((y0 + y1) / 2) * S.cam.k : 50 - Math.min(y0, p.y) * S.cam.k;
  applyCam();
}
let drag = null;
stage.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.fc')) return;
  drag = { x: e.clientX, y: e.clientY, cx: S.cam.x, cy: S.cam.y };
  stage.classList.add('drag');
  stage.setPointerCapture(e.pointerId);
});
stage.addEventListener('pointermove', (e) => { if (!drag) return; S.cam.x = drag.cx + e.clientX - drag.x; S.cam.y = drag.cy + e.clientY - drag.y; applyCam(); });
stage.addEventListener('pointerup', () => { drag = null; stage.classList.remove('drag'); });
stage.addEventListener('wheel', (e) => {
  const sc = e.target.closest('.code, textarea.ed, textarea.fed');
  if (sc && !e.ctrlKey && !e.metaKey && sc.scrollHeight > sc.clientHeight) return; // scroll the file, not the canvas
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    const r = stage.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k2 = Math.min(2.5, Math.max(0.15, S.cam.k * Math.exp(-e.deltaY * 0.01)));
    S.cam.x = mx - (mx - S.cam.x) * (k2 / S.cam.k); S.cam.y = my - (my - S.cam.y) * (k2 / S.cam.k); S.cam.k = k2;
  } else { S.cam.x -= e.deltaX; S.cam.y -= e.deltaY; }
  applyCam();
}, { passive: false });
// ⌘+ / ⌘− / ⌘0 zoom the canvas, not the page (capture phase, so it works inside the editor too)
function zoomBy(f) {
  const r = stage.getBoundingClientRect(), mx = r.width / 2, my = r.height / 2;
  const k2 = Math.min(2.5, Math.max(0.15, S.cam.k * f));
  S.cam.x = mx - (mx - S.cam.x) * (k2 / S.cam.k); S.cam.y = my - (my - S.cam.y) * (k2 / S.cam.k); S.cam.k = k2;
  applyCam(); drawLines();
}
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
  const k = e.code === 'Equal' || e.code === 'NumpadAdd' || e.key === '+' || e.key === '=' ? 'in'
    : e.code === 'Minus' || e.code === 'NumpadSubtract' || e.key === '-' || e.key === '_' ? 'out'
    : e.code === 'Digit0' || e.code === 'Numpad0' || e.key === '0' ? 'reset' : null;
  if (!k) return;
  e.preventDefault(); e.stopPropagation();
  if (k === 'reset') zoomBy(1 / S.cam.k); else zoomBy(k === 'in' ? 1.2 : 1 / 1.2);
}, true);
cardsEl.addEventListener('scroll', (e) => {
  if (!e.target.classList?.contains('code')) return;
  (S.scroll ||= new Map()).set(e.target.closest('.fc').dataset.k, e.target.scrollTop);
  drawLines();
}, true);

// ---------------------------------------------------------------- interaction
// ---------------------------------------------------------------- dragging cards
// Grab a card anywhere that isn't a control, a step, code or the editor, and move it.
// Lines follow; the spot is kept until the next trace starts.
let cardDrag = null, justDragged = false;
cardsEl.addEventListener('pointerdown', (e) => {
  const card = e.target.closest('.fc');
  if (!card || e.button !== 0) return;
  if (e.target.closest('button, textarea, input, select, .code, .st, .chip, .rb, .res, [data-a]:not([data-a="name"])')) return;
  cardDrag = { card, k: card.dataset.k, x: e.clientX, y: e.clientY, l: card.offsetLeft, t: card.offsetTop, moved: false, id: e.pointerId };
});
window.addEventListener('pointermove', (e) => {
  if (!cardDrag) return;
  const dx = (e.clientX - cardDrag.x) / S.cam.k, dy = (e.clientY - cardDrag.y) / S.cam.k;
  if (!cardDrag.moved && Math.hypot(dx, dy) < 3) return;
  if (!cardDrag.moved) { cardDrag.moved = true; cardDrag.card.classList.add('dragging'); getSelection()?.removeAllRanges(); }
  cardDrag.card.style.left = cardDrag.l + dx + 'px'; cardDrag.card.style.top = cardDrag.t + dy + 'px';
  drawLines();
});
window.addEventListener('pointerup', () => {
  if (!cardDrag) return;
  const d = cardDrag; cardDrag = null;
  if (!d.moved) return;
  d.card.classList.remove('dragging');
  const p = { x: d.card.offsetLeft, y: d.card.offsetTop };
  S.moved.set(d.k, p);
  if (S.placed.has(d.k)) S.placed.set(d.k, { ...S.placed.get(d.k), ...p });
  justDragged = true; setTimeout(() => { justDragged = false; }, 0); // the click that ends a drag isn't a click
});
cardsEl.addEventListener('click', async (e) => {
  if (justDragged) { e.stopPropagation(); return; }
  const t = e.target.closest('[data-a]');
  const card = e.target.closest('.fc');
  if (!t || !card) return;
  const k = card.dataset.k, a = t.dataset.a;
  if (a === 'fsave') return saveFile();
  if (a === 'ftrace') { if (t.dataset.id) { S.railOpen = true; focusOn(t.dataset.id); } return; }
  if (a === 'split' || (e.altKey && card.dataset.id)) { e.preventDefault(); return openSplit(card.dataset.id || idOfKey(k)); }
  if (a === 'name') return;
  if ((e.metaKey || e.ctrlKey) && t.closest('.code')) {
    const w = wordAt(e.clientX, e.clientY), line = e.target.closest('.cl');
    const ks = (line?.dataset.keys || '').split('|').filter(Boolean);
    const hit = ks.find((x) => !x.includes(':') && nameOf(x) === w) || ks.find((x) => x.includes(w || '\u0000'));
    if (!hit) { toast(w ? `<code>${esc(w)}</code> isn’t a call into your code on this line.` : 'Nothing to open here.', 3000); return; }
    // same file: it's already in this window, so jump in place and leave a way back
    const hd = !hit.includes(':') ? await node(hit) : null;
    const codeEl = t.closest('.code');
    if (hd && !hd.error && hd.file === loaded(card.dataset.id || k)?.file && codeEl) {
      const from = +line.querySelector('.n').textContent;
      const target = codeEl.querySelector(`[data-l="${hd.loc[0]}-${hd.loc[0]}"]`);
      codeEl.querySelectorAll('.cl.jump').forEach((x) => x.classList.remove('jump'));
      if (target) { codeEl.scrollTo({ top: target.offsetTop - 30, behavior: 'smooth' }); target.classList.add('jump'); }
      card.querySelector('.backpill')?.remove();
      const pill = document.createElement('button'); pill.className = 'backpill'; pill.textContent = `← back to line ${from}`;
      pill.onclick = (ev) => { ev.stopPropagation(); const r = codeEl.querySelector(`[data-l="${from}-${from}"]`); codeEl.scrollTo({ top: (r?.offsetTop || 0) - 60, behavior: 'smooth' }); pill.remove(); };
      codeEl.parentElement.insertBefore(pill, codeEl);
      return;
    }
    remember();
    const set = S.open.get(k) || new Set(); set.add(hit); S.open.set(k, set);
    const before = new Set(S.placed.keys()); await render();
    const fresh = [...S.placed.keys()].filter((x) => !before.has(x)); flash(fresh); reveal([k, ...fresh]);
    return;
  }
  if (a === 'why') {
    e.stopPropagation();
    S.why ||= new Map();
    const wk = `${k}|${t.dataset.r}`;
    if (S.why.has(wk)) { S.why.delete(wk); return render(); }
    S.why.set(wk, { loading: true }); render();
    const w = await api('why', { id: card.dataset.id || k, row: t.dataset.r });
    S.why.set(wk, w); return render();
  }
  if (a === 'scroll') return;
  if (a === 'save') return saveEdit();
  remember();
  if (a === 'expand') {
    const pk = k.slice(k.indexOf(':') + 1);
    if (k.startsWith('more:')) S.upAll.add(pk); else S.upOpen.add(pk);
    const before = new Set(S.placed.keys());
    await render();
    const fresh = [...S.placed.keys()].filter((x) => !before.has(x));
    flash(fresh); reveal(fresh);
    return;
  }
  if (a === 'minus' && S.editing === k) { S.editing = null; S.edText = null; }
  else if (a === 'plus' && lvl(k) === 3 && editable(k)) {
    S.hist.pop();
    S.editing = k; S.edText = null;
    await source(loaded(k).file);
    await render(); reveal([k]);
    const ta = cardsEl.querySelector('textarea.ed');
    if (ta) { // caret and view at the method, not the top of the file
      const from = +ta.dataset.from, lh = parseFloat(getComputedStyle(ta).lineHeight) || 16;
      const at = ta.value.split('\n').slice(0, from - 1).join('\n').length + (from > 1 ? 1 : 0);
      ta.focus({ preventScroll: true }); ta.setSelectionRange(at, at);
      ta.scrollTop = Math.max(0, from - 4) * lh; ta.previousElementSibling.scrollTop = ta.scrollTop;
    }
    return;
  }
  else if (a === 'minus' || a === 'plus') { const l = lvl(k); S.level.set(k, Math.max(0, Math.min(3, l + (a === 'plus' ? 1 : -1)))); }
  if (a === 'open') {
    const set = S.open.get(k);
    if (set?.size) S.open.delete(k);
    else { const d = await node(k); if (d && !d.error) openAll(k, d); }
  }
  if (a === 'chip') { const set = S.open.get(k) || new Set(); set.add(t.dataset.t); S.open.set(k, set); }
  if (a === 'row') {
    const set = S.open.get(k) || new Set();
    const ks = t.dataset.keys.split('|');
    const on = ks.some((x) => set.has(x));
    for (const x of ks) on ? set.delete(x) : set.add(x);
    S.open.set(k, set);
    if (!on) for (const x of ks) if (x.startsWith('grp:')) { /* a save group opens with its rows listed */ }
  }
  const before = new Set(S.placed.keys());
  await render();
  const fresh = [...S.placed.keys()].filter((x) => !before.has(x));
  if (a === 'row' || a === 'open' || a === 'chip') { flash(fresh); reveal([k, ...fresh]); }
  if (a === 'plus') reveal([k]);
});
cardsEl.addEventListener('dblclick', (e) => {
  const card = e.target.closest('.fc');
  if (!card || e.target.closest('button,.code,[data-a="row"]')) return;
  const k = card.dataset.id || card.dataset.k;
  if (/^(grp|blk|mail|rake|stack|more):/.test(k) || k === S.focus) return;
  focusOn(k);
});
function flash(keys) { for (const k of keys) cardsEl.querySelector(`.fc[data-k="${CSS.escape(k)}"]`)?.classList.add('flash'); }
window.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input')) { if (e.key === 'Escape') { e.target.blur(); $('#fresults').hidden = true; } return; }
  if (e.key === 'Escape') { e.preventDefault(); back(); }
  if (e.key === '/') { e.preventDefault(); $('#fsearch').focus(); }
  if (e.key === 'f' && S.focus) centerOn(S.focus);
});

// ---------------------------------------------------------------- ways in (left rail)
const KIND = { check: 'Checks it (if / unless / ?)', query: 'Queries by it (where)', compute: 'Computes with it', read: 'Reads it', serialize: 'Sends it out', http: 'HTTP endpoints', federation: 'Other servers (ActivityPub)', cli: 'Command line', rake: 'Rake tasks', scheduled: 'Schedules', job: 'Jobs started by name', view: 'Templates', mail: 'Mailers', unknown: 'No caller found' };
const KIND1 = { check: 'check', query: 'query', compute: 'computation', read: 'read', serialize: 'serializer', http: 'HTTP endpoint', federation: 'kind of incoming activity', cli: 'tootctl command', rake: 'rake task', scheduled: 'scheduled job', job: 'job', view: 'template', mail: 'mailer', unknown: 'unreached root' };
const PLURAL = { 'kind of incoming activity': 'kinds of incoming activity', 'tootctl command': 'tootctl commands', 'HTTP endpoint': 'HTTP endpoints', 'rake task': 'rake tasks', 'scheduled job': 'scheduled jobs' };
const plural = (n, s) => `${n} ${n === 1 ? s : PLURAL[s] || s + 's'}`;
// where the person started, when they came in from words on the screen
function uiHTML() {
  const u = S.fromUI;
  if (!u) return '';
  return `<div class="r-ui"><div class="k">Started from the screen</div>
    <div class="s"><span class="n">1</span>The button or label <b>“${esc(u.label)}”</b><div class="cd">${esc(u.shownIn)} · text key ${esc(u.key)}</div></div>
    <div class="s"><span class="n">2</span>runs <code>${esc(u.action)}()</code>${u.by === 'name' ? ' <span class="b likely" style="font-size:10px;padding:0 4px;border-radius:4px;border:1px solid var(--border-strong);color:var(--ink-3)" title="The screen does not import it directly; matched by name">matched by name</span>' : ''}<div class="cd">${esc(u.actionFile)}:${u.actionLine}</div></div>
    <div class="s"><span class="n">3</span>which sends <b>${esc(u.request)}</b></div>
    <div class="s"><span class="n">4</span>handled by <span class="chip" data-a="go" data-id="${esc(u.id)}">${esc(short(u.id))}</span> (the card on the canvas)</div></div>`;
}
function renderRail() {
  if (!S.up || !S.railOpen) { rail.hidden = true; document.body.classList.remove('rail-open'); return; }
  rail.hidden = false; document.body.classList.add('rail-open');
  const up = S.up;
  const roots = up.roots;
  if (S.railTab === 'fx' && !up.column) { rail.innerHTML = uiHTML() + prHTML() + fxRail(); return; }
  if (up.column) { rail.innerHTML = uiHTML() + prHTML() + columnRail(up); return; }
  let h = uiHTML() + prHTML() + `<div class="r-h"><h2>${tabsHTML()}<button class="x" data-a="close" title="Hide">×</button></h2><div class="for">${esc(short(up.id))}</div>`;
  if (!roots.length) {
    h += `<div class="r-sum">${up.self ? `This is itself an entry point: <b>${esc(up.self.text)}</b>${up.self.routed ? ` <span class="cd" style="font-family:var(--mono);font-size:10px;color:var(--ink-3)">${esc(up.self.routed)}</span>` : ''}.` : rootOf(up.id) ? 'This is itself an entry point.' : 'Nothing in the app calls this. It may be called dynamically (by name), from a template, or only from tests.'}</div></div>`;
    rail.innerHTML = h; return;
  }
  const kinds = Object.keys(KIND).filter((k) => roots.some((r) => r.label.kind === k));
  const n = (k) => roots.filter((r) => r.label.kind === k).length;
  const strong = roots.filter((r) => !r.label.weak);
  const asyncN = strong.filter((r) => r.async).length, likelyN = strong.filter((r) => r.likely).length, saveN = strong.filter((r) => r.implied).length;
  h += `<div class="r-sum"><b>${strong.length} entry point${strong.length === 1 ? '' : 's'}</b> reach this: ${kinds.filter((k) => !['view', 'mail', 'unknown', 'job'].includes(k)).map((k) => plural(n(k), KIND1[k])).join(', ')}.`;
  if (asyncN) h += ` ${asyncN} of them get here only through a background job.`;
  if (saveN) h += ` ${saveN} only because a record is saved (a callback).`;
  h += '</div>';
  // the surprising ones: kinds in the minority
  const main = kinds.includes('http') ? 'http' : kinds.sort((a, b) => n(b) - n(a))[0];
  const odd = strong.filter((r) => r.label.kind !== main && ['cli', 'rake', 'federation', 'scheduled'].includes(r.label.kind));
  if (odd.length && strong.length > 1) {
    const ex = [...new Map(odd.map((r) => [r.label.kind, r])).values()].slice(0, 3);
    h += `<div class="surprise">Not only ${KIND[main] === KIND.http ? 'web requests' : KIND[main].toLowerCase()}: also ${ex.map((r) => `<b>${esc(r.label.text)}</b>`).join(', ')}${odd.length > ex.length ? ` and ${odd.length - ex.length} more` : ''}.</div>`;
  }
  h += `<div class="r-kinds">${kinds.map((k) => `<span class="r-kind ${S.kindsOff.has(k) ? 'off' : ''}" data-a="kind" data-k="${k}">${esc(KIND[k])} ${n(k)}</span>`).join('')}</div></div>`;
  // the paths themselves are the left side of the canvas; this panel only sums them up
  rail.innerHTML = h;
}

// ---------------------------------------------------------------- what it changes (rail tab)
// Everything that leaves the method: records and columns, cascades, jobs and email, HTTP, Redis,
// cache, broadcasts, search, files. Each item keeps the path that causes it; click to lay it out.
function tabsHTML() {
  return `<span class="tabs"><span class="tab ${S.railTab !== 'fx' ? 'on' : ''}" data-a="tab" data-t="up">Entry points</span><span class="tab ${S.railTab === 'fx' ? 'on' : ''}" data-a="tab" data-t="fx">⚡ What it changes</span></span>`;
}
async function loadFx() {
  const id = S.focus;
  const fx = await api('flow/effects', { id });
  if (S.focus !== id) return;
  S.fx = fx; renderRail();
}
const FXG = [
  ['db', 'Database', 'Records it writes, and the columns it sets'],
  ['cascade', 'Deletes that cascade', 'dependent: rules on the records it destroys'],
  ['job', 'Jobs it starts', ''], ['mail', 'Email', ''],
  ['http', 'Other servers (HTTP)', ''], ['broadcast', 'Live updates (streaming)', ''],
  ['redis', 'Redis', ''], ['cache', 'Cache', ''], ['search', 'Search index', ''], ['file', 'Files', ''],
];
function fxRow(it, i) {
  const via = it.via === S.focus ? `line ${it.line}` : `${short(it.via)}:${it.line}`;
  const tags = `${it.later ? '<span class="b later">later</span>' : ''}${it.escapes ? '<span class="b esc" title="Runs inside a database transaction but cannot be undone: if the transaction rolls back, this already happened">not undone on rollback</span>' : ''}${it.maybe ? '<span class="b likely" title="On a path through a choice made at runtime (strategy or dispatch by type)">possible</span>' : ''}`;
  let main = '';
  if (it.type === 'db') {
    const verb = it.op === 'create' ? 'creates' : it.op === 'destroy' ? 'deletes' : 'updates';
    main = `${verb} <b>${esc(it.model.split('::').pop())}</b>${it.cols?.length ? ` <span class="cols">${it.cols.slice(0, 6).map((c) => `<span class="col" data-a="col" data-id="col:${esc(it.table)}.${esc(c)}">${esc(c)}</span>`).join('')}${it.cols.length > 6 ? ` +${it.cols.length - 6}` : ''}</span>` : ''}${it.n > 1 ? ` <span class="h">${it.n} places</span>` : ''}`;
  } else if (it.type === 'cascade') {
    const walk = (c, d = 0) => c.map((x) => `<div class="casc" style="padding-left:${d * 12}px">${x.how === 'destroy' ? 'destroys' : x.how === 'delete_all' ? 'deletes (no callbacks)' : x.how === 'nullify' ? 'unlinks' : x.how === 'db-cascade' ? 'the database deletes' : x.how === 'db-nullify' ? 'the database unlinks' : x.how === 'restrict_with_error' || x.how === 'restrict_with_exception' ? 'refuses if it has' : x.how.replace('_', ' ')} ${x.db ? '' : 'its '}${esc(x.assoc)}${x.db ? ' <span class=\"h\">(foreign key)</span>' : ''}${x.then?.length ? walk(x.then, d + 1) : ''}</div>`).join('');
    main = `deleting a <b>${esc(it.model.split('::').pop())}</b> also:${walk(it.chain.slice(0, 12))}${it.chain.length > 12 ? `<div class="casc">+${it.chain.length - 12} more</div>` : ''}`;
  } else main = `<b>${esc((it.name || '').split('::').pop())}</b>`;
  return `<div class="fx-row" data-a="fx" data-i="${i}"><div class="t">${main}</div><div class="m">${tags}<span class="via">${esc(via)}</span></div></div>`;
}
function fxRail() {
  let h = `<div class="r-h"><h2>${tabsHTML()}<button class="x" data-a="close" title="Hide">×</button></h2><div class="for">${esc(short(S.focus))}</div>`;
  const fx = S.fx;
  if (!fx || fx.id !== S.focus) { if (!fx) loadFx(); return h + '<div class="r-sum">Following everything it runs…</div></div>'; }
  // one row per model+operation for db writes (columns merged), one per item otherwise
  const db = new Map(), rest = [];
  for (const it of fx.items) {
    if (it.type !== 'db') { rest.push(it); continue; }
    const k = `${it.model}|${it.op}|${it.later}`;
    const r = db.get(k);
    if (r) { r.n++; for (const c of it.columns) if (!r.cols.includes(c)) r.cols.push(c); if (!it.maybe && r.maybe) Object.assign(r, { ...it, cols: r.cols, n: r.n }); }
    else db.set(k, { ...it, cols: [...it.columns], n: 1 });
  }
  const all = [...db.values(), ...rest];
  S.fxRows = all;
  const now = all.filter((x) => !x.later), later = all.filter((x) => x.later), esc_ = all.filter((x) => x.escapes).sort((a, b) => ['http', 'mail', 'job', 'broadcast', 'search', 'redis', 'file'].indexOf(a.type) - ['http', 'mail', 'job', 'broadcast', 'search', 'redis', 'file'].indexOf(b.type));
  h += `<div class="r-sum"><b>${all.length} things</b> change outside this method, across ${fx.methods} methods it can run: <b>${now.length}</b> right away, <b>${later.length}</b> later in background jobs.${all.some((x) => x.maybe) ? ' Gray “possible” ones sit behind a choice made at runtime.' : ''}</div>`;
  if (esc_.length) h += `<div class="surprise"><b>${esc_.length} can't be undone by a rollback.</b> They run inside a database transaction, so if it fails they have already happened: ${esc_.slice(0, 3).map((x) => `<b>${esc((x.name || x.type).split('::').pop())}</b> (${esc(short(x.via))})`).join(', ')}${esc_.length > 3 ? ` and ${esc_.length - 3} more` : ''}.</div>`;
  h += '</div>';
  for (const g of fx.gaps || []) {
    const m = g.model.split('::').pop(), verb = g.op === 'destroy' ? 'delete' : 'create';
    h += `<div class="r-g gap"><div class="r-gh">Other places that ${verb} a ${esc(m)}</div><div class="r-gs">${g.siblings.length === 1 ? `The other place that ${verb}s a ${esc(m)} also does these` : `Most of the ${g.siblings.length} other places that ${verb} a ${esc(m)} also do these`}, and this one doesn't. A missed step, or on purpose?</div>`;
    for (const x of g.missing) h += `<div class="fx-row"><div class="t"><b>${esc(x.label)}</b> <span class="h">${x.by.length} of ${g.siblings.length}</span></div><div class="m">${x.by.slice(0, 3).map((b) => `<span class="chip" data-a="go" data-id="${esc(b)}">${esc(short(b))}</span>`).join(' ')}</div></div>`;
    h += '</div>';
  }
  for (const [t, title, sub] of FXG) {
    const xs = all.map((x, i) => [x, i]).filter(([x]) => x.type === t);
    if (!xs.length) continue;
    xs.sort(([a], [b]) => a.maybe - b.maybe || a.later - b.later || a.path.length - b.path.length);
    h += `<div class="r-g"><div class="r-gh">${esc(title)} <span class="why">${xs.length}</span></div>${sub ? `<div class="r-gs">${esc(sub)}</div>` : ''}`;
    h += xs.slice(0, S.fxAll?.has(t) ? 999 : 8).map(([x, i]) => fxRow(x, i)).join('');
    if (xs.length > 8 && !S.fxAll?.has(t)) h += `<div class="r-row" data-a="fxmore" data-k="${t}" style="color:var(--ink-3)"><span class="t">+ ${xs.length - 8} more</span></div>`;
    h += '</div>';
  }
  h += `<div class="r-note">Everything this method's own code can cause, through calls, callbacks on save and jobs it starts. Click one to lay out the path that causes it on the right. ${fx.truncated ? 'Stopped after 500 methods.' : ''}</div>`;
  return h;
}
// lay a path out on the canvas: open each hop from the focus to the method that causes the effect
async function openPath(it) {
  const p = it.path.length && it.path[0] === S.focus ? it.path : [S.focus, ...it.path];
  const keys = [S.focus];
  const add = (a, b) => { const set = S.open.get(a) || new Set(); set.add(b); S.open.set(a, set); };
  for (let i = 0; i + 1 < p.length; i++) {
    await node(p[i]);
    const es = edgesOf(keys[keys.length - 1].startsWith('grp:') ? keys[keys.length - 2] : p[i]);
    const e = es.find((x) => x.to === p[i + 1]);
    if (!e) break;
    if (e.kind === 'implied') { const g = `grp:${p[i]}:${e.at}:${e.model}`; add(p[i], g); add(g, p[i + 1]); keys.push(g); }
    else add(p[i], e.childKey);
    keys.push(p[i + 1]);
  }
  const last = p[p.length - 1];
  if ((it.type === 'job' || it.type === 'mail')) {
    await node(last);
    const e = edgesOf(last).find((x) => x.kind === 'later' && x.line === it.line);
    if (e?.childKey) { add(last, e.childKey); keys.push(e.childKey); }
  }
  S.hot = { key: last, line: it.line };
  await render();
  reveal(keys.slice(-3)); flash([last]);
  const el = cardsEl.querySelector(`.fc[data-k="${CSS.escape(last)}"] [data-l^="${it.line}-"]`);
  el?.classList.add('hot');
}

// a column's rail: who reads it, grouped by how; the serializers that send it out
function columnRail(up) {
  const d = loaded(up.id);
  const all = [...up.roots, ...(up.extra || [])];
  const kinds = ['check', 'query', 'compute', 'read', 'serialize'].filter((k) => all.some((r) => r.label.kind === k));
  let h = `<div class="r-h"><h2>Who reads it<button class="x" data-a="close" title="Hide">×</button></h2><div class="for">${esc(short(up.id))}</div>`;
  h += `<div class="r-sum"><b>${all.length} place${all.length === 1 ? '' : 's'}</b> read this column; <b>${d?.column?.writers ?? '?'}</b> write it (cards on the right).${kinds.includes('check') ? ' Readers that <b>check</b> it are the ones a change of meaning (nil vs false, a new value) breaks quietly.' : ''}</div></div>`;
  for (const k of kinds) {
    const rs = all.filter((r) => r.label.kind === k);
    h += `<div class="r-g"><div class="r-gh">${esc(KIND[k])} <span class="why">${rs.length}</span></div>`;
    for (const r of rs) h += `<div class="r-row" ${up.roots.includes(r) ? `data-a="pin" data-id="${esc(r.id)}"` : ''} title="${esc(r.file || '')}:${r.line || ''}"><span class="t">${esc(short(r.id))}</span><span class="h">:${r.line || ''}</span></div>`;
    h += '</div>';
  }
  h += `<div class="r-note">Found by reading every method's calls, conditions, queries, permitted params and serializers, with receivers typed where possible. SQL in strings and views (templates) are not covered.</div>`;
  return h;
}
function prHTML() {
  const pr = S.pr;
  if (!pr) return '';
  let h = `<div class="pr-box"><div class="pr-h">Reviewing <code>${esc(pr.sha.slice(0, 9))}</code></div><div class="pr-s">${esc(pr.subject)}</div>`;
  for (const b of pr.behavior) {
    const m = b.model.split('::').pop();
    h += `<div class="pr-sec">What a ${esc(m)} save now does differently</div>`;
    const evs = [...new Set([...b.added, ...b.removed].map((x) => x.on))];
    for (const ev of evs) {
      h += `<div class="pr-ev">When a ${esc(m)} is ${ev === 'create' ? 'created' : ev === 'destroy' ? 'destroyed' : 'updated'}</div>`;
      for (const x of b.added.filter((x) => x.on === ev)) h += `<div class="pr-row add" ${x.to ? `data-a="go" data-id="${esc(x.to)}"` : ''}>+ ${esc(x.label)} <span class="pr-src">${esc(x.file.split('/').pop())}:${x.line}</span></div>`;
      for (const x of b.removed.filter((x) => x.on === ev)) h += `<div class="pr-row rem">− ${esc(x.label)} <span class="pr-src">was ${esc(x.file.split('/').pop())}:${x.line}</span></div>`;
      const ws = b.writers[ev] || [];
      if (ws.length) h += `<div class="pr-w">${ev === 'create' ? 'Created' : ev === 'destroy' ? 'Destroyed' : 'Updated'} by ${ws.slice(0, 4).map((w) => `<span class="chip" data-a="go" data-id="${esc(w)}">${esc(short(w))}</span>`).join(' ')}${ws.length > 4 ? ` +${ws.length - 4}` : ''}</div>`;
    }
  }
  if (pr.breaks?.length) {
    h += `<div class="pr-sec">Could break</div>`;
    for (const b of pr.breaks) {
      h += `<div class="pr-brk"><div class="pr-bt"><span class="pr-bk">${esc({ nil: 'return value', signature: 'parameters', 'job-args': 'queued jobs', column: 'column', table: 'table' }[b.kind] || b.kind)}</span> <span class="chip" data-a="go" data-id="${esc(b.id)}">${esc(short(b.id))}</span> ${esc(b.text)}</div>`;
      for (const x of b.sites || []) h += `<div class="pr-row" data-a="go" data-id="${esc(x.from)}" title="${esc(x.text)}">${esc(short(x.from))}${x.tests ? ' <span class="pr-mod">tests for nil</span>' : ''} <span class="pr-src">${esc((x.file || '').split('/').pop())}:${x.line}</span><div class="pr-code">${esc(x.text.slice(0, 90))}</div></div>`;
      if (!b.sites?.length && b.siteNote) h += `<div class="pr-w">No ${esc(b.siteNote)} found.</div>`;
      h += '</div>';
    }
  }
  if (pr.effectsDiff?.length) {
    h += `<div class="pr-sec">What it now causes, and no longer causes</div>`;
    for (const e of pr.effectsDiff) {
      h += `<div class="pr-ev"><span class="chip" data-a="go" data-id="${esc(e.id)}">${esc(short(e.id))}</span></div>`;
      for (const x of e.added) h += `<div class="pr-row add">+ ${esc(x.label)}${x.later ? ' (later)' : ''} <span class="pr-src">${esc(short(x.via))}:${x.line}</span></div>`;
      for (const x of e.removed) h += `<div class="pr-row rem">− ${esc(x.label)} <span class="pr-src">was ${esc(short(x.via))}:${x.line}</span></div>`;
    }
  }
  if (pr.changed.length || pr.removed.length) {
    h += `<div class="pr-sec">Methods it touches</div>`;
    for (const c of pr.changed) h += `<div class="pr-row ${S.focus === c.id ? 'on' : ''}" data-a="go" data-id="${esc(c.id)}">${c.added ? '<span class="pr-new">new</span>' : '<span class="pr-mod">changed</span>'} ${esc(short(c.id))}</div>`;
    for (const c of pr.removed) h += `<div class="pr-row rem">removed ${esc(short(c.id))}</div>`;
  }
  return h + '</div>';
}
rail.addEventListener('click', (e) => {
  const g = e.target.closest('[data-a="go"]');
  if (g) { focusOn(g.dataset.id); return; }
  const t = e.target.closest('[data-a]');
  if (!t) return;
  if (t.dataset.a === 'close') { S.railOpen = false; renderRail(); return; }
  if (t.dataset.a === 'tab') { S.railTab = t.dataset.t; renderRail(); return; }
  if (t.dataset.a === 'fxmore') { (S.fxAll ||= new Set()).add(t.dataset.k); renderRail(); return; }
  if (t.dataset.a === 'col') { focusOn(t.dataset.id); return; }
  if (t.dataset.a === 'fx') { remember(); openPath(S.fxRows[+t.dataset.i]); return; }
  if (t.dataset.a === 'weak') { (S.showWeak ||= new Set()).add(t.dataset.k); renderRail(); return; }
  remember();
  if (t.dataset.a === 'pin') {
    const id = t.dataset.id;
    if (S.pinned.has(id)) S.pinned.delete(id);
    else { S.pinned.add(id); const r = rootOf(id); const p = [...r.path].reverse(); for (let i = 1; i < p.length - 1; i++) S.upOpen.add('u:' + p.slice(1, i + 1).join('>')); }
  }
  if (t.dataset.a === 'kind') { const k = t.dataset.k; S.kindsOff.has(k) ? S.kindsOff.delete(k) : S.kindsOff.add(k); S._trie = null; }
  render().then(() => { if (t.dataset.a === 'pin' && S.pinned.has(t.dataset.id)) { const r0 = rootOf(t.dataset.id); const rk = 'u:' + [...r0.path].reverse().slice(1).join('>'); const p = S.placed.get(rk); if (p) { const r = stage.getBoundingClientRect(); S.cam.x = 60 - p.x * S.cam.k; S.cam.y = r.height * 0.4 - p.y * S.cam.k; applyCam(); } flash([rk]); } });
});

// ---------------------------------------------------------------- search
const box = $('#fsearch'), res = $('#fresults');
let sel = 0, rows = [];
box.addEventListener('input', async () => {
  const q = box.value.trim();
  if (!q) { res.hidden = true; return; }
  const [ms, es, us] = await Promise.all([api('search', { q }), api('flow/entries', { q }), api('flow/ui', { q }).catch(() => [])]);
  if (box.value.trim() !== q) return; // a newer keystroke owns the list
  const uiRows = us.filter((u) => u.id).slice(0, 5).map((u) => ({ ...u, type: 'ui' }));
  rows = [...uiRows, ...es.slice(0, 6).map((e) => ({ ...e, type: 'entry' })), ...ms.filter((r) => r.type === 'method').slice(0, 10)];
  sel = 0;
  res.innerHTML = rows.map((r, i) => r.type === 'ui'
    ? `<div class="res ${i === sel ? 'sel' : ''}" data-i="${i}"><span class="ty">on screen</span><span class="nm" style="font-family:var(--sans)">“${esc(r.label)}” <span style="color:var(--ink-3)">→ ${esc(r.request)}</span></span><span style="color:var(--ink-3);font-size:11px">${esc(r.shownIn.split('/').pop())}</span></div>`
    : r.type === 'entry'
    ? `<div class="res ${i === sel ? 'sel' : ''}" data-i="${i}"><span class="ty">${esc(r.kind)}</span><span class="nm" style="font-family:var(--sans)">${esc(r.text)}</span><span style="color:var(--ink-3);font-size:11px">${esc(short(r.id))}</span></div>`
    : `<div class="res ${i === sel ? 'sel' : ''}" data-i="${i}"><span class="ty">method</span><span class="nm">${esc(short(r.id))}</span><span style="color:var(--ink-3);font-size:11px">${esc(r.file || '')}</span></div>`).join('');
  res.hidden = !rows.length;
});
box.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length; [...res.children].forEach((c, i) => c.classList.toggle('sel', i === sel)); e.preventDefault(); }
  if (e.key === 'Enter' && rows[sel]) { res.hidden = true; box.value = ''; box.blur(); pick(rows[sel]); }
});
res.addEventListener('click', (e) => { const r = e.target.closest('.res'); if (!r) return; res.hidden = true; box.value = ''; pick(rows[+r.dataset.i]); });
function pick(r) { S.railOpen = true; S.fromUI = r.type === 'ui' ? r : null; focusOn(r.id); }

// ---------------------------------------------------------------- file tree
// Folders → files → methods, like any editor's explorer. Click a method to put it in the
// middle; files and folders that hold a card on the canvas are marked.
const T = { files: [], open: new Set(), methods: new Map(), cur: null };
const tlist = $('#tlist');
async function loadTree() {
  T.files = (await api('tree')).files || [];
  // open the first level, and the app/ folder if there is one, so there is something to click
  for (const f of T.files) T.open.add(f.split('/')[0]);
  renderTree();
}
function treeNodes() {
  const root = { dirs: new Map(), files: [] };
  for (const f of T.files) {
    const parts = f.split('/'); let n = root;
    for (let i = 0; i < parts.length - 1; i++) { const p = parts.slice(0, i + 1).join('/'); if (!n.dirs.has(p)) n.dirs.set(p, { name: parts[i], dirs: new Map(), files: [] }); n = n.dirs.get(p); }
    n.files.push(f);
  }
  return root;
}
const onCanvasFiles = () => new Set([...cardsEl.querySelectorAll('.fc[data-id]')].map((c) => loaded(c.dataset.id)?.file).filter(Boolean));
const onCanvasIds = () => new Set([...cardsEl.querySelectorAll('.fc[data-id]')].map((c) => c.dataset.id));
function renderTree() {
  if (EMBED) return;
  const files = onCanvasFiles(), ids = onCanvasIds();
  const curFile = S.file || loaded(S.focus)?.file;
  let h = '';
  const row = (depth, cls, tw, label, attrs, title = '') => `<div class="tn ${cls}" style="padding-left:${8 + depth * 12}px" ${attrs} title="${esc(title)}"><span class="tw">${tw}</span><span class="tl">${label}</span></div>`;
  const walk = (n, depth) => {
    // a folder with exactly one subfolder and no files collapses into one row (app/models/concerns)
    for (const [p, d0] of n.dirs) {
      let d = d0, path = p, name = d.name;
      while (!d.files.length && d.dirs.size === 1) { const [[p2, d2]] = d.dirs; path = p2; name += '/' + d2.name; d = d2; }
      const op = T.open.has(path);
      const has = [...files].some((f) => f.startsWith(path + '/'));
      h += row(depth, `dir ${has ? 'on' : ''}`, op ? '▾' : '▸', esc(name), `data-dir="${esc(path)}"`);
      if (op) walk(d, depth + 1);
    }
    for (const f of n.files) {
      const op = T.open.has(f);
      h += row(depth, `file ${files.has(f) ? 'on' : ''} ${f === curFile ? 'cur' : ''}`, op ? '▾' : '▸', esc(f.split('/').pop()), `data-file="${esc(f)}"`, f);
      if (op) {
        const ms = T.methods.get(f);
        if (!ms) h += row(depth + 1, 'meth', '', '…', '');
        else {
          // methods under their class; the class row only when the file holds more than one
          const owners = [...new Set(ms.map(ownerOf))];
          for (const o of owners) {
            const d2 = owners.length > 1 ? depth + 2 : depth + 1;
            if (owners.length > 1) h += row(depth + 1, 'tcls', '', esc(o.split('::').pop()), '', o);
            for (const m of ms.filter((x) => ownerOf(x) === o)) h += row(d2, `meth ${ids.has(m) ? 'on' : ''} ${m === S.focus ? 'cur' : ''}`, '', esc(m.slice(o.length)), `data-m="${esc(m)}" data-f="${esc(f)}"`, m);
          }
        }
      }
    }
  };
  walk(treeNodes(), 0);
  tlist.innerHTML = h;
}
async function openFile(f) {
  T.open.add(f);
  if (!T.methods.has(f)) { T.methods.set(f, null); renderTree(); const d = await api('file', { path: f }); T.methods.set(f, d.methods || []); F.defs.set(f, d.defs || []); }
  renderTree();
}
function revealInTree(id) {
  const f = loaded(id)?.file;
  if (!f) return;
  const parts = f.split('/');
  for (let i = 1; i < parts.length; i++) T.open.add(parts.slice(0, i).join('/'));
  openFile(f).then(() => tlist.querySelector('.tn.cur')?.scrollIntoView({ block: 'nearest' }));
}
tlist.addEventListener('click', (e) => {
  const t = e.target.closest('.tn'); if (!t) return;
  if (t.dataset.dir) { const p = t.dataset.dir; T.open.has(p) ? T.open.delete(p) : T.open.add(p); renderTree(); }
  else if (t.dataset.file) {
    const f = t.dataset.file;
    if (e.target.closest('.tw') && T.open.has(f)) { T.open.delete(f); renderTree(); return; } // the arrow folds the method list
    openFile(f); openFileCard(f);
  }
  else if (t.dataset.m) { const f = t.dataset.f; openFileCard(f, { line: (F.defs.get(f) || []).find((x) => x.id === t.dataset.m)?.from }); }
});
// review a change: pick a commit, the canvas opens in PR mode (?pr=sha)
{
  const btn = $('#freview'), list = $('#fcommits');
  if (qs.get('pr')) btn.textContent = 'Exit review';
  btn.addEventListener('click', async () => {
    if (qs.get('pr')) { location.href = `?repo=${encodeURIComponent(S.repo)}${S.focus ? `&m=${encodeURIComponent(S.focus)}` : ''}`; return; }
    if (!list.hidden) { list.hidden = true; return; }
    list.hidden = false; list.innerHTML = '<div class="res">Loading commits…</div>';
    const cs = await api('commits', { n: 40 });
    list.innerHTML = cs.map((c) => `<div class="res" data-sha="${esc(c.sha)}"><span class="ty">${esc(c.short)}</span><span class="nm" style="font-family:var(--sans)">${esc(c.subject)}</span><span style="color:var(--ink-3);font-size:11px">${esc(c.author)} · ${esc(c.date)}</span></div>`).join('') || '<div class="res">No commits.</div>';
  });
  list.addEventListener('click', (e) => { const r = e.target.closest('[data-sha]'); if (r) location.href = `?repo=${encodeURIComponent(S.repo)}&pr=${r.dataset.sha.slice(0, 12)}`; });
  document.addEventListener('click', (e) => { if (!e.target.closest('.fb-review')) list.hidden = true; });
}
// repo picker
(async () => {
  const sel = $('#frepo'); if (!sel) return;
  const rs = await fetch('/api/repos').then((r) => r.json());
  sel.innerHTML = rs.map((r) => `<option ${r.name === S.repo ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
  sel.addEventListener('change', () => { location.href = `?repo=${encodeURIComponent(sel.value)}`; });
})();
loadTree();

window.app = { S, render, focusOn, centerOn, back, applyCam, fit, reveal, openSplit, closeSplit, syncShared };
(async () => {
  if (qs.get('pr')) {
    S.pr = await fetch(`/api/flow/pr?repo=${S.repo}&sha=${encodeURIComponent(qs.get('pr'))}`).then((r) => r.json());
    S.rev = S.pr.sha;
    S.prChanged = new Set(S.pr.changed.map((c) => c.id));
  }
  const start = qs.get('m') || S.pr?.changed[0]?.id;
  if (start) focusOn(start, { keep: true });
  else if (qs.get('f')) { const f = qs.get('f'); const parts = f.split('/'); for (let i = 1; i < parts.length; i++) T.open.add(parts.slice(0, i).join('/')); openFile(f); openFileCard(f, { line: +qs.get('l') || null, keep: true }); }
  else $('#fempty').hidden = false;
})();
