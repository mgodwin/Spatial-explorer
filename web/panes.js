// Method panes: open a method to read it as an interface card plus pseudocode,
// and open what it calls as further panes to the right (Finder columns).
//
// Server side is server/pane.js. Rows come from the IR; Claude only rewrites their
// labels (asked once when a pane opens, cached) and answers Why for one row at a time,
// with the git history of those lines. Lines between panes go from the row you opened
// to the interface card of the method it opened.

import { highlightLine, esc } from './highlight.js';

const P = {
  ids: [],              // open panes, left to right
  from: [],             // from[i] = row id in pane i-1 that opened pane i
  data: new Map(),      // id -> { iface, rows, hidden, labels }
  view: new Map(),      // id -> 'list' | 'code'
  why: new Map(),       // `${id}|${row}` -> answer | 'loading'
  openGroups: new Set(),
};
let ctx = null;         // { api, el, onChange }

export function initPanes(c) {
  ctx = c;
  const el = document.createElement('div');
  el.id = 'panes';
  el.hidden = true;
  el.innerHTML = '<div class="pn-track"><svg class="pn-lines"></svg><div class="pn-cols"></div></div>';
  c.stage.appendChild(el);
  ctx.el = el;
  el.addEventListener('click', onClick);
  el.addEventListener('scroll', drawLines, { passive: true });
  window.addEventListener('resize', drawLines);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && P.ids.length && !e.target.closest?.('input,textarea')) closePanes(); });
}

export const panesOpen = () => P.ids.length > 0;
export const paneIds = () => [...P.ids];

export async function openPanes(ids) {
  P.ids = []; P.from = [];
  for (const id of ids) { P.ids.push(id); P.from.push(null); }
  render();
  for (const id of ids) load(id);
}

function openAfter(index, id, rowId) {
  P.ids = P.ids.slice(0, index + 1).concat(id);
  P.from = P.from.slice(0, index + 1).concat(rowId);
  render();
  load(id);
  requestAnimationFrame(() => { ctx.el.scrollTo({ left: ctx.el.scrollWidth, behavior: 'smooth' }); });
}

export function closePanes() {
  P.ids = []; P.from = [];
  ctx.el.hidden = true;
  document.body.classList.remove('panes-open');
  ctx.onChange?.();
}

async function load(id) {
  if (!P.data.has(id)) {
    try { P.data.set(id, await ctx.api('pane', { id })); } catch (e) { P.data.set(id, { error: String(e.message || e) }); }
    render();
  }
  const d = P.data.get(id);
  if (d?.labels?.missing) {
    d.labels = { pending: true };
    render();
    try { d.labels = (await ctx.api('pane', { id, mode: 'generate' })).labels; } catch (e) { d.labels = { error: String(e.message || e) }; }
    render();
  }
}

// ---------------------------------------------------------------- rendering

const KW = (t) => `<span class="pn-kw">${t}</span>`;
const lnTxt = (l) => (l ? (l[0] === l[1] ? `${l[0]}` : `${l[0]}–${l[1]}`) : '');
const tagHTML = (t) => `<span class="pn-tag ${t.kind}">${esc(t.t)}</span>`;

function label(d, r) {
  const l = (d.labels?.rows || []).find((x) => x.id === r.id);
  return l ? { text: l.text, qual: l.qual } : null;
}

function rowHTML(id, d, r, depth) {
  const L = label(d, r);
  const why = P.why.get(`${id}|${r.id}`);
  const opens = r.target && r.k !== 'group';
  const lines = `<span class="pn-ln">${lnTxt(r.lines)}</span>`;
  const whyBtn = `<button class="pn-whyb${why ? ' on' : ''}" data-why="${esc(r.id)}" title="Why does this exist? Includes the history of these lines">Why</button>`;
  let main;
  const code = (s) => `<span class="pn-code">${esc(s)}</span>`;
  switch (r.k) {
    case 'if': main = `${KW(r.neg ? 'Unless' : 'If')} ${L?.text ? `<span class="pn-cond" title="${esc(r.cond)}">${esc(L.text)}</span>` : code(r.cond)}`; break;
    case 'else': main = KW('Otherwise'); break;
    case 'loop': main = `${KW('For each')} ${L?.text ? `<span class="pn-cond" title="${esc(r.cond)}">${esc(L.text)}</span>` : code(r.cond.replace(/^for each /, ''))}`; break;
    case 'txn': main = KW('In one transaction'); break;
    case 'rescue': main = `${KW('If it fails with')} ${code(r.cond)}`; break;
    case 'guard': main = L?.text ? `<b>${esc(L.text)}</b>` : `<b>${esc(r.text)}</b> ${code(r.cond)}`; break;
    case 'unknown': main = `${code(r.text)}${r.times > 1 ? ` <span class="pn-x">×${r.times}</span>` : ''} <span class="pn-q">not resolved</span>`; break;
    default: main = `<b>${esc(L?.text || r.text)}</b>${r.times > 1 && !L?.text ? ` <span class="pn-x">×${r.times}</span>` : ''}`;
  }
  const qual = L?.qual ? `<span class="pn-q">${esc(L.qual)}</span>` : '';
  const tags = (r.tags || []).map(tagHTML).join('');
  const caret = opens ? `<span class="pn-open" title="Open ${esc(r.target)}">▸</span>` : r.k === 'group' ? `<span class="pn-open">${P.openGroups.has(`${id}|${r.id}`) ? '▾' : '▸'}</span>` : '<span class="pn-open none"></span>';
  const cls = ['pn-row', `k-${r.k}`, opens ? 'opens' : '', P.from[P.ids.indexOf(id) + 1] === r.id ? 'sel' : ''].join(' ');
  let h = `<div class="${cls}" data-row="${esc(r.id)}" ${opens ? `data-open="${esc(r.target)}"` : ''} ${r.k === 'group' ? `data-group="${esc(r.id)}"` : ''} style="--d:${depth}">${caret}<span class="pn-main">${main}${qual}</span>${tags}${whyBtn}${lines}</div>`;
  if (why) h += whyHTML(why, depth);
  if (r.k === 'group' && P.openGroups.has(`${id}|${r.id}`)) {
    h += `<div class="pn-kids" style="--d:${depth}">${r.items.map((x) => `<div class="pn-row opens k-helper" data-open="${esc(x.target)}" data-row="${esc(r.id)}" style="--d:${depth + 1}"><span class="pn-open">▸</span><span class="pn-main"><b>${esc(x.text)}</b></span>${(x.tags || []).map(tagHTML).join('')}<span class="pn-ln">${lnTxt(x.lines)}</span></div>`).join('')}</div>`;
  }
  if (r.children?.length) h += `<div class="pn-kids" style="--d:${depth}">${r.children.map((c) => rowHTML(id, d, c, depth + 1)).join('')}</div>`;
  return h;
}

const BADGE = { confident: 'Confident', likely: 'Likely', unclear: 'Unclear purpose' };
function whyHTML(w, depth) {
  const pad = `style="--d:${depth}"`;
  if (w === 'loading') return `<div class="pn-why" ${pad}><div class="pn-wait">Reading the code and the history of these lines…</div></div>`;
  const commits = (w.commits || []).map((c) => `<div class="pn-ev"><span class="d">${esc(c.date)}</span><span class="p">${c.pr ? `#${esc(c.pr)}` : esc(c.sha)}</span><span class="s">${esc(c.subject.replace(/\s*\(#\d+\)\s*$/, ''))}</span></div>`).join('');
  const err = w.error === 'no-credentials' ? 'The explanation needs Anthropic credentials (ant auth login or ANTHROPIC_API_KEY). History below is from git.' : w.error === 'no-sdk' ? 'Run npm install to enable explanations. History below is from git.' : w.error ? `No explanation (${esc(w.error)}).` : '';
  return `<div class="pn-why" ${pad}>
    ${w.why ? `<div class="pn-wh"><span class="pn-badge ${esc(w.confidence)}">${BADGE[w.confidence] || ''}</span></div><p>${esc(w.why)} <span class="ai">✦</span></p>${w.basis ? `<div class="pn-basis">${esc(w.basis)}</div>` : ''}` : `<div class="pn-wait">${err}</div>`}
    ${commits || w.history ? `<div class="pn-hist"><div class="pn-hh">History${w.history ? '' : ''}</div>${w.history ? `<p>${esc(w.history)} <span class="ai">✦</span></p>` : ''}${commits}<div class="pn-basis">git log on lines ${esc(lnTxt(w.lines))}: ${(w.commits || []).length} commits${w.skipped ? `, ${w.skipped} formatting-only skipped` : ''}</div></div>` : `<div class="pn-basis">No history found for these lines${w.historyError ? ` (${esc(w.historyError.slice(0, 80))})` : ''}.</div>`}
  </div>`;
}

function ifaceHTML(id, d, i) {
  const x = d.iface;
  const L = d.labels || {};
  const ins = x.params.length ? x.params.map((p) => `<span class="pn-code">${esc(p)}</span>`).join(', ') : '';
  const reads = x.reads.length ? `${ins ? ' ' : ''}<span class="pn-q">${ins ? 'and reads' : 'reads'}</span> ${x.reads.map((r) => `<span class="pn-code">${esc(r)}</span>`).join(', ')}` : '';
  const looks = x.looks.length ? ` <span class="pn-q">· looks up ${esc(x.looks.join(', '))}</span>` : '';
  const by = x.callers.length ? `<span class="pn-q">${x.queued ? 'queued by' : 'called by'} ${esc(x.callers.join(', '))}${x.callerCount > x.callers.length ? ` +${x.callerCount - x.callers.length}` : ''}</span>` : '';
  const out = L.out && L.out !== 'nothing' && x.out !== 'nothing' ? esc(L.out) : esc(x.out);
  return `<div class="pn-if${i === 0 ? ' first' : ''}">
    <div class="pn-name"><span>${esc(x.name)}</span>${i === 0 ? '<button class="pn-x-btn" data-close title="Close panes (Esc)">×</button>' : ''}</div>
    <div class="pn-io"><span class="pn-k">in</span><span>${ins || reads ? ins + reads : '<span class="pn-q">nothing</span>'}${looks}</span></div>
    <div class="pn-io"><span class="pn-k">out</span><span>${out}${x.notes.length ? ` <span class="pn-q">· ${esc(x.notes.join(' · '))}</span>` : ''}</span></div>
    ${by ? `<div class="pn-io"><span class="pn-k"></span>${by}</div>` : ''}
  </div>`;
}

function paneHTML(id, i) {
  const d = P.data.get(id);
  if (!d) return `<div class="pn" data-pane="${i}"><div class="pn-if"><div class="pn-name">${esc(id)}</div><div class="pn-wait">reading…</div></div></div>`;
  if (d.error || !d.iface) return `<div class="pn" data-pane="${i}"><div class="pn-if"><div class="pn-name">${esc(id)}</div><div class="pn-wait">Not indexed${d.error ? ` (${esc(d.error)})` : ''}.</div></div></div>`;
  const view = P.view.get(id) || 'list';
  const L = d.labels || {};
  const sum = L.summary ? `<div class="pn-sum">${esc(L.summary)} <span class="ai">✦</span></div>` : L.pending ? `<div class="pn-sum pn-wait">writing summary…</div>` : '';
  const body = view === 'code'
    ? `<div class="pn-src" data-src="${esc(id)}">${srcCache.get(d.iface.file) ? srcHTML(d) : '<div class="pn-wait">loading source…</div>'}</div>`
    : `<div class="pn-rows">${d.rows.map((r) => rowHTML(id, d, r, 0)).join('') || '<div class="pn-wait">Nothing to show above the code: open the code view.</div>'}</div>${d.hidden ? `<div class="pn-foot">${d.hidden} unresolved lookup${d.hidden > 1 ? 's' : ''} not shown; they are in the code view.</div>` : ''}`;
  return `<div class="pn${i === P.ids.length - 1 ? ' last' : ''}" data-pane="${i}">
    ${ifaceHTML(id, d, i)}
    <div class="pn-joint"></div>
    <div class="pn-body">
      <div class="pn-hd"><span class="pn-file">${esc(d.iface.file)}:${esc(lnTxt(d.iface.lines))}</span>
        <span class="pn-tg"><button data-view="list" class="${view === 'list' ? 'on' : ''}" title="Steps">≡</button><button data-view="code" class="${view === 'code' ? 'on' : ''}" title="Source">&lt;/&gt;</button><a class="pn-flow" href="flow.html?repo=${encodeURIComponent(ctx.repo?.() || new URLSearchParams(location.hash.slice(1)).get('repo') || '')}&m=${encodeURIComponent(id)}" target="_blank" title="Open its flow: ways in on the left, everything it runs on the right">Flow ↗</a></span></div>
      ${sum}
      ${body}
    </div>
  </div>`;
}

const srcCache = new Map();
function srcHTML(d) {
  const lines = srcCache.get(d.iface.file).split('\n');
  const [a, b] = d.iface.lines || [1, lines.length];
  return lines.slice(a - 1, b).map((l, k) => `<div class="pn-sl"><span class="pn-ln">${a + k}</span><code>${highlightLine(l)}</code></div>`).join('');
}

function render() {
  if (!ctx) return;
  const el = ctx.el;
  el.hidden = P.ids.length === 0;
  document.body.classList.toggle('panes-open', !el.hidden);
  if (el.hidden) return;
  $('.pn-cols', el).innerHTML = P.ids.map((id, i) => paneHTML(id, i)).join('');
  for (const id of P.ids) {
    const d = P.data.get(id);
    if ((P.view.get(id) || 'list') === 'code' && d?.iface && !srcCache.has(d.iface.file)) {
      srcCache.set(d.iface.file, null);
      ctx.api('source', { path: d.iface.file }).then((t) => { srcCache.set(d.iface.file, t); render(); });
    }
  }
  drawLines();
  ctx.onChange?.();
}
const $ = (s, el = document) => el.querySelector(s);

function drawLines() {
  const el = ctx?.el;
  if (!el || el.hidden) return;
  const track = $('.pn-track', el), svg = $('.pn-lines', el);
  const tb = track.getBoundingClientRect();
  svg.setAttribute('width', track.scrollWidth); svg.setAttribute('height', track.scrollHeight);
  let paths = '';
  for (let i = 1; i < P.ids.length; i++) {
    const row = el.querySelector(`.pn[data-pane="${i - 1}"] .pn-row[data-row="${CSS.escape(P.from[i] || '')}"]`);
    const card = el.querySelector(`.pn[data-pane="${i}"] .pn-if`);
    if (!row || !card) continue;
    const a = row.getBoundingClientRect(), b = card.getBoundingClientRect();
    const pane = row.closest('.pn').getBoundingClientRect();
    const x1 = pane.right - tb.left - 6, y1 = a.top + a.height / 2 - tb.top;
    const x2 = b.left - tb.left, y2 = b.top + Math.min(28, b.height / 2) - tb.top;
    const mx = (x1 + x2) / 2;
    paths += `<circle cx="${x1}" cy="${y1}" r="3.5"/><path d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}"/>`;
  }
  svg.innerHTML = paths;
}

// ---------------------------------------------------------------- interaction

async function onClick(e) {
  const t = e.target;
  if (t.closest('[data-close]')) return closePanes();
  const paneEl = t.closest('.pn');
  if (!paneEl) return;
  const i = +paneEl.dataset.pane, id = P.ids[i];
  const v = t.closest('[data-view]');
  if (v) { P.view.set(id, v.dataset.view); return render(); }
  const w = t.closest('[data-why]');
  if (w) return toggleWhy(id, w.dataset.why);
  const row = t.closest('.pn-row');
  if (!row) return;
  if (row.dataset.open) return openAfter(i, row.dataset.open, row.dataset.row);
  if (row.dataset.group) { const k = `${id}|${row.dataset.group}`; P.openGroups.has(k) ? P.openGroups.delete(k) : P.openGroups.add(k); return render(); }
}

async function toggleWhy(id, rid) {
  const k = `${id}|${rid}`;
  if (P.why.has(k) && P.why.get(k) !== 'loading') { P.why.delete(k); return render(); }
  if (P.why.get(k) === 'loading') return;
  P.why.set(k, 'loading'); render();
  let w;
  try { w = await ctx.api('why', { id, row: rid }); } catch (e) { w = { error: String(e.message || e) }; }
  P.why.set(k, w); render();
}

export const _P = P; // debugging
window.__panes = { P, render: () => render() };
