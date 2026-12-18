// Spatial Software Explorer — canvas client.
//
// Model: a *materialized subgraph* of the repository's behavioral IR. Nothing is
// shown until it is reached by search or by following a port. Every visible
// object is a projection of an IR entity, and every port maps back to IR ops
// with exact source locations.
//
// Detail is decided per card, not globally:
//   footprint tier  ← focus (graph distance), pins, PR significance, local bias
//   rendered LOD    ← projected screen size of that footprint (camera zoom)
// so the focal method can show source while its neighbors show contracts and
// the periphery shows names — foveated, not a scaled bitmap.
import { dedupEdges, prSeed } from './core.js';
import { regionHTML, regionSpan } from './region.js';
import { storyHTML, effectsHTML, fullLines, mergeStories, storyTargets, markCrossings } from './story.js';
import { initPanes, openPanes, paneIds, panesOpen } from './panes.js';
import { highlightLine, langOf, esc } from './highlight.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const stage = $('#stage'), world = $('#world'), nodesEl = $('#nodes'), lanesEl = $('#lanes'), edgeG = $('#edgegroup');

// ------------------------------------------------------------------ state
const S = {
  rgOpen: new Set(), // expanded helpers and callback lists inside behavior regions (mid|path)
  detailZ: 0.55, // legacy (unused by method cards)
  detail: 'auto',  // auto: fidelity follows the screen space each card has; manual: fixed level
  fid: 2,          // requested level in manual mode (index into FID)
  scope: 'uniform', // uniform: every card gets the level; focus: the focus gets more, the rest less
  repo: null, head: 'WORKTREE', base: null,
  pr: null,               // semantic diff payload
  view: 'diff',           // before | diff | after (PR mode)
  projection: 'execution',
  cam: { x: 80, y: 60, z: 0.9 },
  focus: null,            // method id or box id
  selPort: null,          // {node, port}
  valueHL: null,          // {method, ops:Set}
  order: 0,
  lens: 'folders',
};
const G = { boxes: new Map(), methods: new Map() };
const cache = { method: new Map(), entity: new Map(), source: new Map(), consumers: new Map() };

// --------------------------------------------------------------------- api
async function api(path, params = {}) {
  const q = new URLSearchParams({ repo: S.repo, ...params });
  const r = await fetch(`/api/${path}?${q}`);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  return path === 'source' ? r.text() : r.json();
}
const revs = () => (S.pr ? [S.pr.head, S.pr.base] : [S.head]);
async function getMethod(id, rev = S.pr ? S.pr.head : S.head) {
  const k = `${rev}|${id}`;
  if (!cache.method.has(k)) cache.method.set(k, api('method', { id, rev }).catch(() => null));
  return cache.method.get(k);
}
async function getEntity(id, rev = S.pr ? S.pr.head : S.head) {
  const k = `${rev}|${id}`;
  if (!cache.entity.has(k)) cache.entity.set(k, api('entity', { id, rev }).catch(() => null));
  return cache.entity.get(k);
}
async function getSource(path, rev) {
  const k = `${rev}|${path}`;
  if (!cache.source.has(k)) cache.source.set(k, api('source', { path, rev }).then((t) => t.split('\n')).catch(() => null));
  return cache.source.get(k);
}
// synchronous peeks (data already loaded)
const peek = new Map(); // `${rev}|${id}` -> resolved data
async function load(kind, id, rev) {
  const v = await (kind === 'm' ? getMethod(id, rev) : getEntity(id, rev));
  peek.set(`${kind}|${rev}|${id}`, v);
  return v;
}
const pm = (id, rev) => peek.get(`m|${rev}|${id}`);
const pe = (id, rev) => peek.get(`e|${rev}|${id}`);
const headRev = () => (S.pr ? S.pr.head : S.head);
const baseRev = () => (S.pr ? S.pr.base : null);
// which version of a method a card shows
function mData(id) {
  if (!S.pr) return pm(id, S.head);
  if (S.view === 'before') return pm(id, S.pr.base) || pm(id, S.pr.head);
  return pm(id, S.pr.head) || pm(id, S.pr.base);
}
function eData(id) {
  if (!S.pr) return pe(id, S.head);
  return (S.view === 'before' ? pe(id, S.pr.base) : pe(id, S.pr.head)) || pe(id, S.pr.head) || pe(id, S.pr.base);
}
async function loadMethodAllRevs(id) { await Promise.all(revs().map((r) => load('m', id, r))); }
async function loadEntityAllRevs(id) { await Promise.all(revs().map((r) => load('e', id, r))); }

// ------------------------------------------------------------- graph model
const LANES = [ // top to bottom: the request on top, background work at the bottom
  ['http', 'HTTP requests'], ['view', 'Presentation'], ['service', 'Services'], ['model', 'Domain models'],
  ['app', 'Supporting code (app/lib)'], ['lib', 'Library'], ['other', 'Other'], ['config', 'Config'], ['mail', 'Mailers'],
  ['db', 'Database'], ['external', 'External systems'], ['job', 'Background jobs'],
];
const laneIndex = (l) => { const i = LANES.findIndex((x) => x[0] === l); return i < 0 ? LANES.findIndex((x) => x[0] === 'other') : i; };

function ownerOf(mid) { const m = mid.match(/^(.*?)[#.]([^#.]+)$/); return m ? m[1] : mid; }
function shortName(mid) { const m = mid.match(/^(.*?)([#.][^#.]+)$/); return m ? m[2] : mid; }

async function ensureClass(cid, anchorBox, dir) {
  if (G.boxes.has(cid)) return G.boxes.get(cid);
  await loadEntityAllRevs(cid);
  const e = eData(cid);
  const lane = e?.lane || 'other';
  const a = anchorBox && G.boxes.get(anchorBox);
  const b = { id: cid, kind: 'class', lane, col: a ? a.col + (dir || 1) : 0, order: S.order++, members: [] };
  G.boxes.set(cid, b);
  return b;
}

async function revealMethod(mid, { anchor = null, dir = 1, focus = false, silent = false } = {}) {
  if (!mid) return;
  await loadMethodAllRevs(mid);
  loadAnn(mid, false);
  const d = mData(mid);
  if (!d) { toast(`No indexed method ${mid}`); return; }
  const cid = d.owner;
  const anchorBox = anchor ? (G.methods.get(anchor)?.cls || anchor) : null;
  const box = await ensureClass(cid, anchorBox, dir);
  if (!G.methods.has(mid)) {
    G.methods.set(mid, { id: mid, cls: cid, order: S.order++, pinned: false, bias: 0 });
    box.members.push(mid);
  }
  if (focus) S.focus = mid;
  if (!silent) await relayout();
}

async function revealBox(kind, id, { anchor = null, dir = 1 } = {}) {
  if (G.boxes.has(id)) return;
  const a = anchor && (G.boxes.get(anchor) || G.boxes.get(G.methods.get(anchor)?.cls));
  G.boxes.set(id, { id, kind, lane: kind === 'table' ? 'db' : 'external', col: a ? a.col + dir : 0, order: S.order++, members: [] });
}

// Domain concepts: a model as what it means (its links and rules), not as a table or
// a list of methods. Shown when directly relevant (an input or a record written), and
// expanded one association at a time by the reader.
const conceptCache = new Map();
async function conceptData(cid) {
  if (!conceptCache.has(cid)) conceptCache.set(cid, api('meaning', { id: cid }).catch(() => null));
  return conceptCache.get(cid);
}
// per-concept plain summaries (/api/explain): read from cache on reveal, written on focus
const EXPL = new Map();
async function loadExpl(cid, generate = false) {
  if (EXPL.get(cid)?.summary || (EXPL.has(cid) && !generate)) return;
  EXPL.set(cid, { pending: generate });
  if (generate) { measureCache.clear(); annRelayoutSoon(); }
  if (generate && !PRIMER?.product && !PRIMER?.error) await loadPrimer(true);
  const x = await api('explain', { id: cid, mode: generate ? 'generate' : 'cached' }).catch(() => null);
  EXPL.set(cid, x?.summary ? x : {});
  measureCache.clear(); annRelayoutSoon();
}
async function revealConcept(cid, { anchor = null, dir = 1 } = {}) {
  loadExpl(cid, false);
  const id = `concept:${cid}`;
  if (G.boxes.has(id)) return;
  const [d] = await Promise.all([conceptData(cid), loadEntityAllRevs(cid)]);
  if (!d?.id) return;
  const a = anchor && (G.boxes.get(anchor) || G.boxes.get(G.methods.get(anchor)?.cls));
  G.boxes.set(id, { id, kind: 'concept', ent: cid, data: d, col: a ? a.col + dir : 0, order: S.order++, members: [] });
}
const conceptLinks = (d) => [...(d?.fields || []).filter((f) => f.link).map((f) => ({ name: f.name, type: f.type, kind: 'belongs_to' })), ...(d?.links || []).filter((l) => l.type), ...(d?.inbound || []).map((x) => ({ name: x.name.replace(/_/g, ' '), type: x.from, kind: 'inbound' }))];
function conceptLevel(b) {
  if (b.fix != null) return b.fix;
  const base = S.detail === 'manual' ? S.fid : autoLevel(b.fid);
  if (S.scope !== 'focus' || !S.focus) return base;
  return S.focus === b.id ? Math.min(5, base + 1) : Math.max(0, Math.min(base - 1, 2));
}
// Concept card content by fidelity: name -> purpose (what it is) -> links -> rules.
function conceptRows(b, L) {
  const links = conceptLinks(b.data);
  const max = L >= 3 ? 10 : 5;
  const vis = L >= 2 && linksShown(b);
  return { links, shown: vis ? links.slice(0, max) : [], more: vis ? Math.max(0, links.length - max) : 0, about: L >= 1 ? (PRIMER?.glossary?.find((g) => g.model === b.ent)?.plain || EXPL.get(b.ent)?.summary || b.data?.about || b.data?.summary || '') : '', rules: L >= 3 ? (b.data?.rules || []).slice(0, 6) : [], life: !b.data?.actions && L >= 2 ? (b.data?.lifecycle || []).slice(0, L >= 3 ? 5 : 3) : [] };
}
// Small models show their relationships; big ones (Account has ~90) keep them indexed
// and counted, drawn only on request. Actions lead: what you can do to the record.
const linksShown = (b) => b.showLinks ?? conceptLinks(b.data).length <= 6;
const fxText = (fx) => fx ? [fx.writes.length ? `writes ${fx.writes.map((x) => x.split('::').pop()).join(', ')}` : '', fx.later.length ? `later: ${fx.later.map((x) => x.split(/[#.]/)[0].split('::').pop()).join(', ')}` : '', fx.external.length ? `calls ${fx.external.join(', ')}` : ''].filter(Boolean).join(' · ') : '';
function actionsHTML(b, L) {
  const A = b.data?.actions;
  if (!A || (!A.lifecycle.length && !A.methods.length)) return '';
  const opened = new Set((b.opened || []).map((o) => o.port));
  const life = A.lifecycle.map((l) => {
    const later = [...new Set(l.callbacks.flatMap((c) => c.fx?.later || []))];
    return `<div class="crow act ${opened.has(`life:${l.verb}`) ? 'shown' : ''} ${b.triggered?.has(l.verb) ? 'trig' : ''}" data-act="openLife" data-arg="${l.verb}" data-ports="life:${l.verb}" title="Show the callbacks ${esc(l.verb)} runs"><span class="cn">${l.verb}</span><span class="ct">${l.callbacks.length} callback${l.callbacks.length > 1 ? 's' : ''}${later.length ? ` · later: ${esc(later.map((x) => x.split(/[#.]/)[0].split('::').pop()).slice(0, 2).join(', '))}` : ''}</span><span class="dot"></span></div>`;
  }).join('');
  const cap = L >= 3 ? 10 : 5;
  const meths = A.methods.slice(0, cap).map((m) => `<div class="crow act ${opened.has(`act:${m.id}`) ? 'shown' : ''}" data-act="openAction" data-arg="${esc(m.id)}" data-ports="act:${esc(m.id)}" title="${esc(m.id)}"><span class="cn">${esc(m.name)}</span><span class="ct">${esc(fxText(m.fx))}</span><span class="dot"></span></div>`).join('');
  const more = A.methods.length > cap || A.more ? `<div class="crow more">+${A.methods.length - cap + A.more} more actions</div>` : '';
  const skip = b.skips ? `<div class="crow more">${esc(b.skips)} skips callbacks</div>` : '';
  return `<div class="csec-l">actions</div>${life}${skip}${meths}${more}`;
}
function conceptSize(b) {
  const L = Math.min(b.fid ?? 0, 3), fs = FID_FONT[L], k = b.k || 1;
  const w = Math.max(FID_W[Math.min(L, 2)], Math.round(b.ent.split('::').pop().length * fs * 0.62 + 40 + fs * 4));
  const key = `concept|${b.id}|${L}|${w}|${G.boxes.size}|${!!EXPL.get(b.ent)?.summary}|${!!EXPL.get(b.ent)?.pending}|${linksShown(b)}|${(b.opened || []).length}`;
  if (measureCache.has(key)) return [Math.round(w * k), Math.round(measureCache.get(key) * k)];
  const el = measurer();
  el.style.width = `${w}px`; el.style.fontSize = `${fs}px`;
  el.className = `card concept measuring fid-${FID[L]}`;
  el.innerHTML = conceptHTML(b, L);
  const h = Math.ceil(el.scrollHeight + 4);
  measureCache.set(key, h);
  return [Math.round(w * k), Math.round(h * k)];
}

function conceptHTML(b, L, tiny = false) {
  const r = conceptRows(b, L);
  const name = b.ent.split('::').pop();
  const head = `<div class="hd" data-act="meaning"><span class="cicon">◆</span><span class="nm">${esc(name)}</span><span class="lod">${b.data?.kind === 'record' ? 'record' : 'concept'}</span></div>`;
  if (L === 0 || tiny) return head;
  const ex = L >= 2 ? EXPL.get(b.ent) : null;
  const aiAbout = r.about && (r.about === EXPL.get(b.ent)?.summary || r.about === PRIMER?.glossary?.find((g) => g.model === b.ent)?.plain);
  const about = (EXPL.get(b.ent)?.pending && !r.about ? `<div class="aipend"><span class="amark">✦</span>writing summary…</div>` : '') + (r.about ? `<div class="cabout${aiAbout ? ' ai' : ''}">${gloss(r.about)}${aiAbout ? '<span class="amark" title="Written by Claude from the code, schema and docs">✦</span>' : ''}</div>` : '') + (ex?.summary && ex.summary !== r.about ? `<div class="cabout tech ai">${gloss(ex.summary)}<span class="amark">✦</span></div>` : '') + (L >= 3 && ex?.example ? `<div class="cabout tech">e.g. ${esc(ex.example)}</div>` : '');
  const rows = r.shown.map((l) => {
    const shown = G.boxes.has(`concept:${l.type}`);
    return `<div class="crow ${shown ? 'shown' : ''}" data-act="expandConcept" data-arg="${esc(l.type)}" data-ports="assoc:${esc(l.name)}" title="${shown ? '' : 'Show '}${esc(l.type)}"><span class="cn">${esc(l.name)}</span><span class="ct">${l.kind === 'inbound' ? '← ' : l.kind === 'has_many' || l.kind === 'has_and_belongs_to_many' ? 'many ' : ''}${esc(l.type.split('::').pop())}</span><span class="dot"></span></div>`;
  }).join('');
  const more = r.more ? `<div class="crow more" data-act="lodp">+${r.more} more links</div>` : '';
  const rules = r.rules.map((x) => `<div class="crules" data-act="meaning">${esc(x.text)}</div>`).join('');
  const life = r.life.map((x) => `<div class="clife"><span class="clbl">${esc(x.event)}</span> ${esc(x.what)}</div>`).join('');
  const acts = L >= 2 ? actionsHTML(b, L) : '';
  const nl = r.links.length;
  const linkHead = L >= 2 && nl ? `<div class="csec-l link" data-act="toggleLinks" title="${linksShown(b) ? 'Hide' : 'Show'} relationships">${nl} relationship${nl > 1 ? 's' : ''} ${linksShown(b) ? '▾' : '▸'}</div>` : '';
  const sum = L === 1 && b.data?.actions ? `<div class="cabout sub">${(b.data.actions.lifecycle.length + b.data.actions.methods.length + b.data.actions.more)} actions · ${nl} relationships</div>` : '';
  const body = about + sum + acts + linkHead + rows + more + rules + life;
  return body ? head + `<div class="body">${body}</div>` : head;
}
function renderConceptBox(b, el) {
  const L = Math.min(b.fid ?? 0, 3), fs = fontOf(b);
  const tiny = fs * S.cam.z < 5.5;
  el.style.fontSize = `${fs}px`;
  el.className = `card concept fid-${FID[L]} ${b.fix != null ? 'fixed' : ''} ${S.focus === b.id ? 'focus' : ''}`;
  const key = `${L}|${tiny}|${b.w}|${!!EXPL.get(b.ent)?.summary}|${!!EXPL.get(b.ent)?.pending}|${!!PRIMER?.product}|${linksShown(b)}|${(b.opened || []).length}|${[...(b.triggered || [])].join()}|${b.skips || ''}|${[...G.boxes.keys()].filter((k) => k.startsWith('concept:')).join()}`;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.innerHTML = conceptHTML(b, L, tiny);
}

function removeNode(id) {
  if (G.methods.has(id)) {
    const m = G.methods.get(id);
    G.methods.delete(id);
    const b = G.boxes.get(m.cls);
    if (b) { b.members = b.members.filter((x) => x !== id); if (!b.members.length) G.boxes.delete(b.id); }
  } else if (G.boxes.has(id)) {
    for (const mid of G.boxes.get(id).members) G.methods.delete(mid);
    G.boxes.delete(id);
  }
  if (S.focus === id) S.focus = null;
}

// "Open" a class: its public interface, chosen by behavioral weight, not all members.
// A model opens as a domain object: the concept itself, the records it points at, the
// records that point at it, and the code that creates or changes it. Its own private
// callbacks stay inside the concept card ("when saved"), not as separate boxes.
async function openModel(cid) {
  await revealConcept(cid);
  loadExpl(cid, true); // opening a model is an explicit action: write its summary if missing
  S.focus = `concept:${cid}`;
  await relayout({ fit: true });
}
// An action on a model: reveal the method (or the callbacks a lifecycle verb runs)
// and what it reaches, each card saying what it does.
async function openAction(boxId, mid, { port = `act:${mid}`, label = '' } = {}) {
  const b = G.boxes.get(boxId);
  await revealMethod(mid, { anchor: boxId, dir: 1, silent: true });
  (b.opened ||= []).some((o) => o.to === mid) || b.opened.push({ port, to: mid, label });
  const d = pm(mid, headRev());
  let n = 0;
  if (d) for (const t of storyTargets(d.story || [])) if (n++ < 5) await revealMethod(t, { anchor: mid, dir: 1, silent: true });
  wantAnn([mid, ...storyTargets(d?.story || []).slice(0, 5)], true);
  // callbacks of what it writes are a badge inside the region, not auto-revealed
}
async function openClass(cid, opts = {}) {
  const e = await getEntity(cid, headRev());
  await loadEntityAllRevs(cid);
  if (!e) return toast(`No class ${cid}`);
  if ((e.ar || e.table) && e.kind !== 'module' && !opts.anchor && !opts.asClass) return openModel(cid);
  const ranked = e.memberContracts.filter(Boolean)
    .map((c) => ({ c, w: weight(c) }))
    .sort((a, b) => b.w - a.w);
  const pub = ranked.filter((x) => x.c.visibility === 'public');
  const pick = (pub.length ? pub : ranked).slice(0, opts.max || 6).map((x) => x.c.id);
  await ensureClass(cid, opts.anchor, opts.dir);
  for (const mid of pick) await revealMethod(mid, { silent: true, anchor: opts.anchor, dir: opts.dir });
  S.focus = cid;
  // immediate neighborhood: resolved callees of the shown interface (as stubs)
  if (!opts.noNeighbors) {
    const callees = new Map();
    for (const mid of pick) {
      const d = pm(mid, headRev());
      for (const o of d?.ops || []) if ((o.k === 'CALL' || o.k === 'SPAWN') && o.target && ownerOf(o.target) !== cid) callees.set(o.target, mid);
      for (const x of [...(d?.summary?.spawns || []), ...(d?.summary?.calls || [])]) if (x.target && ownerOf(x.target) !== cid && !callees.has(x.target)) callees.set(x.target, mid);
    }
    let n = 0;
    for (const [t, from] of callees) { if (n++ >= 8) break; await revealMethod(t, { anchor: from, dir: 1, silent: true }); }
    if (pick[0]) await showEntries(pick[0]);
  }
  await relayout({ fit: !opts.keepCamera });
}

function weight(c) {
  const p = c.ports;
  return p.writes.length * 3 + p.spawns.length * 4 + p.emits.length * 2 + p.external.length * 2 + p.calls.length + p.throws.length + (c.callers || 0) * 0.5 + Math.min(c.lines, 40) / 20 + (c.name === 'call' || c.name === 'perform' ? 5 : 0);
}

// Entry points: what reaches this code from outside (server/entry.js). Revealed
// to the left of the target; long chains are summarized as one "via N" edge.
async function showEntries(mid) {
  const list = await fetch(`/api/entrypoints?repo=${encodeURIComponent(S.repo)}&id=${encodeURIComponent(mid)}`).then((r) => (r.ok ? r.json() : [])).catch(() => []);
  S.entries = { target: mid, list: list.slice(0, 6) };
  for (const e of S.entries.list) if (!e.entry.endsWith('::lifecycle')) await revealMethod(e.entry, { anchor: mid, dir: -1, silent: true });
}
function entryLabel(id) { return S.entries?.list.find((e) => e.entry === id); }

// A write is executing code on a record: show the record, and the callbacks that this
// kind of write runs on it (its side effects). Bulk writes skip callbacks; say so.
const NO_CALLBACKS = /^(update_all|delete_all|update_columns?|delete|insert_all!?|upsert_all|increment_counter|decrement_counter|update_counters)$/;
function verbsOf(persist = '') {
  if (NO_CALLBACKS.test(persist)) return [];
  if (/destroy/.test(persist)) return ['destroy'];
  if (/create|insert/.test(persist)) return ['create'];
  if (/^save!?$/.test(persist)) return ['create', 'update'];
  return ['update'];
}
async function revealWriteEffects(mid) {
  const d = pm(mid, headRev());
  if (!d) return;
  const seen = new Set();
  for (const o of (d.ops || []).filter((o) => o.k === 'WRITE' && o.model)) {
    const k = `${o.model}|${o.persist}`;
    if (seen.has(k)) continue;
    seen.add(k);
    await revealConcept(o.model, { anchor: mid, dir: 1 });
    const b = G.boxes.get(`concept:${o.model}`);
    if (!b) continue;
    const verbs = verbsOf(o.persist);
    (b.triggered ||= new Set());
    if (!verbs.length) { b.skips = o.persist; continue; }
    for (const verb of verbs) {
      b.triggered.add(verb);
      const l = b.data?.actions?.lifecycle.find((x) => x.verb === verb);
      const cbs = (l?.callbacks || []).filter((c) => c.target).sort((x, y) => (y.fx ? y.fx.later.length + y.fx.writes.length + y.fx.external.length : 0) - (x.fx ? x.fx.later.length + x.fx.writes.length + x.fx.external.length : 0));
      for (const c of cbs.slice(0, 6)) {
        await revealMethod(c.target, { anchor: b.id, dir: 1, silent: true });
        (b.opened ||= []).some((x) => x.to === c.target) || b.opened.push({ port: `life:${verb}`, to: c.target, label: c.event, async: true });
      }
      wantAnn(cbs.slice(0, 6).map((c) => c.target), true);
    }
  }
}
async function openMethod(mid, { neighbors = true } = {}) {
  await revealMethod(mid, { focus: true, silent: true });
  setTimeout(() => wantAnn([mid, ...[...G.methods.keys()].filter((k) => k !== mid).slice(0, 8)], true), 0);
  const d = pm(mid, headRev());
  if (neighbors && d) {
    let n = 0;
    // own-class helpers are inlined in the story; reveal the components it reaches
    for (const t of storyTargets(d.story || [])) if (n++ < 8) await revealMethod(t, { anchor: mid, dir: 1, silent: true });
    // the records it is handed (input types proven from what callers pass)
    const ins = (d.ops || []).filter((o) => o.k === 'INPUT' && o.type).map((o) => o.type);
    // records it creates or saves are drawn inside the region as data objects;
    // their callbacks are a badge you can open, not auto-revealed neighbours
    for (const t of new Set(ins)) await revealConcept(t, { anchor: mid, dir: -1 });
    await showEntries(mid);
  }
  await relayout({ fit: true });
}

// ------------------------------------------------------------------- edges
// Edges are derived from the IR of visible methods for the active projection.
const PROJ = {
  execution: new Set(['invoke', 'async', 'lifecycle', 'external', 'input', 'assoc']),
  data: new Set(['data', 'async']),
  state: new Set(['write', 'read', 'lifecycle']),
  failure: new Set(['error', 'invoke']),
  all: new Set(['invoke', 'async', 'lifecycle', 'external', 'data', 'write', 'read', 'error', 'input', 'assoc']),
};

function edgesFor(d, rev) {
  const out = [];
  if (!d) return out;
  const vis = (id) => G.methods.has(id);
  const cv = (t) => t && G.boxes.has(`concept:${t}`);
  for (const o of d.ops) {
    const port = `op:${o.i}`;
    if (o.k === 'INPUT' && cv(o.type)) out.push({ from: `concept:${o.type}`, fp: 'out', to: d.id, tp: port, kind: 'input', label: o.label });
    if (o.k === 'WRITE' && cv(o.model)) out.push({ from: d.id, fp: port, to: `concept:${o.model}`, tp: 'in', kind: 'write', label: (o.attrs || []).map((a) => a.replace(/_id$/, '')).join(', ') || o.persist || '' });
    if (o.k === 'READ' && cv(o.model) && !o.inferred) out.push({ from: `concept:${o.model}`, fp: 'out', to: d.id, tp: port, kind: 'read' });
    if (o.k === 'CALL' && o.target && vis(o.target)) {
      out.push({ from: d.id, fp: port, to: o.target, tp: 'in', kind: 'invoke' });
      if ((o.defs && o.defs.length) || d.ops.some((r) => r.k === 'RETURN' && r.from === o.i)) {
        // port-level data flow: if a return field is selected, connect that field to the exact read
        const sel = S.selPort?.node === o.target && S.selPort.port.startsWith('field:') ? S.selPort.port.slice(6) : null;
        const uses = sel ? (d.field_uses || []).filter((u) => (o.defs || []).includes(u.var) && u.field === sel) : [];
        if (sel && uses.length) {
          const callee = pm(o.target, rev);
          const retOps = (callee?.ops || []).filter((r) => r.k === 'RETURN' && (r.fields || []).includes(sel)).map((r) => `op:${r.i}`);
          const readOps = d.ops.filter((x) => x.loc && uses.some((u) => u.loc[0] === x.loc[0]) && x.i !== o.i).map((x) => `op:${x.i}`);
          out.push({ from: o.target, fp: [`field:${sel}`, ...retOps].join(' '), to: d.id, tp: [...readOps, port].join(' '), kind: 'data', label: `:${sel}` });
        } else out.push({ from: o.target, fp: 'ret', to: d.id, tp: port, kind: 'data', label: (o.defs || []).join(', ') });
      }
    }
    if (o.k === 'SPAWN' && o.target && vis(o.target)) out.push({ from: d.id, fp: port, to: o.target, tp: 'in', kind: 'async', label: `payload: ${(o.payload || []).join(', ') || '∅'}` });
    if (o.k === 'WRITE' && o.table && G.boxes.has(`table:${o.table}`)) out.push({ from: d.id, fp: port, to: `table:${o.table}`, tp: 'in', kind: 'write', label: (o.attrs || []).join(', ') });
    if (o.k === 'READ' && o.table && G.boxes.has(`table:${o.table}`)) out.push({ from: `table:${o.table}`, fp: 'out', to: d.id, tp: port, kind: 'read' });
    if (o.k === 'CALL' && (o.external || o.opaque) && G.boxes.has(`ext:${o.external || o.opaque}`)) out.push({ from: d.id, fp: port, to: `ext:${o.external || o.opaque}`, tp: 'in', kind: 'external' });
    if (o.k === 'WRITE' && d.lifecycle && d.lifecycle[o.i]) {
      for (const cb of d.lifecycle[o.i]) if (cb.target && vis(cb.target)) out.push({ from: d.id, fp: port, to: cb.target, tp: 'in', kind: 'lifecycle', label: cb.event });
    }
    if (o.k === 'THROW') {
      if (S.focus === d.id) for (const c of d.callers || []) if (vis(c.from)) out.push({ from: d.id, fp: port, to: c.from, tp: `op:${c.op}`, kind: 'error', label: o.exc });
    }
  }
  // effects through private helpers that are not on the canvas: attach to the summary port
  const sm = d.summary;
  if (sm) {
    const has = new Set(out.map((e) => `${e.to}|${e.kind}`));
    for (const x of sm.calls) if (vis(x.target) && !vis(x.via) && !has.has(`${x.target}|invoke`)) { out.push({ from: d.id, fp: `sum:${x.target}`, to: x.target, tp: 'in', kind: 'invoke', label: `via ${shortName(x.via)}` }); has.add(`${x.target}|invoke`); }
    for (const x of sm.writes || []) if (cv(x.model) && !vis(x.via) && !has.has(`concept:${x.model}|write`)) { out.push({ from: d.id, fp: 'out', to: `concept:${x.model}`, tp: 'in', kind: 'write', label: `${(x.attrs || []).map((a) => a.replace(/_id$/, '')).join(', ') || x.persist || ''}` }); has.add(`concept:${x.model}|write`); }
    for (const x of sm.spawns) if (x.target && vis(x.target) && !vis(x.via) && !has.has(`${x.target}|async`)) { out.push({ from: d.id, fp: `sum:${x.target}`, to: x.target, tp: 'in', kind: 'async', label: `payload: ${(x.payload || []).join(', ')} (via ${shortName(x.via)})` }); has.add(`${x.target}|async`); }
  }
  return out;
}

function computeEdges() {
  const pairs = [];
  if (!S.pr) {
    for (const id of G.methods.keys()) for (const e of edgesFor(pm(id, S.head), S.head)) pairs.push([e, 'same']);
  } else {
    const H = [], B = [];
    for (const id of G.methods.keys()) { H.push(...edgesFor(pm(id, S.pr.head), S.pr.head)); B.push(...edgesFor(pm(id, S.pr.base), S.pr.base)); }
    // op indexes shift between revisions, so before/after matching ignores ports
    // but keeps the label (field names, call labels) to tell relationships apart
    const sk = (e) => `${e.from}|${e.to}|${e.kind}|${e.label || ''}`;
    const hk = new Set(H.map(sk)), bk = new Set(B.map(sk));
    if (S.view === 'before') B.forEach((e) => pairs.push([e, 'same']));
    else if (S.view === 'after') H.forEach((e) => pairs.push([e, 'same']));
    else { H.forEach((e) => pairs.push([e, bk.has(sk(e)) ? 'same' : 'added'])); B.forEach((e) => { if (!hk.has(sk(e))) pairs.push([e, 'removed']); }); }
  }
  // domain relationships between visible concepts
  for (const b of G.boxes.values()) {
    if (b.kind !== 'concept') continue;
    if (linksShown(b)) for (const l of conceptLinks(b.data)) if (G.boxes.has(`concept:${l.type}`) && `concept:${l.type}` !== b.id)
      pairs.push([{ from: b.id, fp: `assoc:${l.name}`, to: `concept:${l.type}`, tp: 'in', kind: 'assoc', label: l.name }, 'same']);
    for (const o of b.opened || []) if (G.methods.has(o.to)) pairs.push([{ from: b.id, fp: o.port, to: o.to, tp: 'in', kind: o.async ? 'lifecycle' : 'invoke', label: o.label || '' }, 'same']);
  }
  if (S.entries && G.methods.has(S.entries.target)) for (const e of S.entries.list) {
    if (!e.via.length || !G.methods.has(e.entry)) continue; // direct calls already have their edge
    pairs.push([{ from: e.entry, fp: 'out', to: S.entries.target, tp: 'in', kind: e.async ? 'async' : 'invoke', label: `via ${e.via.map((v) => v.split(/[#.]/)[0].split('::').pop()).filter((v, i, a) => a.indexOf(v) === i).join(' › ')}` }, 'same']);
  }
  if (S.trace) for (const l of S.trace.links) if (G.methods.has(l.from) && G.methods.has(l.to)) pairs.push([{ ...l, trace: true }, 'same']);
  return dedupEdges(pairs);
}

// ----------------------------------------------------------- tiers & layout
const TIERS = ['stub', 'contract', 'flow', 'source'];
function graphDistances(edges) {
  const adj = new Map();
  const link = (a, b) => { if (!adj.has(a)) adj.set(a, []); adj.get(a).push(b); };
  for (const e of edges) { link(e.from, e.to); link(e.to, e.from); }
  for (const b of G.boxes.values()) for (const m of b.members) { link(b.id, m); link(m, b.id); }
  const dist = new Map();
  if (!S.focus) return dist;
  const q = [S.focus]; dist.set(S.focus, 0);
  const isClassFocus = G.boxes.has(S.focus);
  while (q.length) {
    const x = q.shift();
    for (const y of adj.get(x) || []) {
      if (dist.has(y)) continue;
      // class membership is containment, not a dependency: members of a focused class are at distance 0
      const step = (G.boxes.has(x) && G.methods.has(y)) ? (x === S.focus && isClassFocus ? 0 : 1) : (G.methods.has(x) && G.boxes.has(y) ? 0 : 1);
      dist.set(y, dist.get(x) + step);
      q.push(y);
    }
  }
  return dist;
}

function significance(id) {
  if (!S.pr) return 0;
  const d = S.pr.methods[id];
  if (d) return d.status === 'moved' ? 0 : d.significance || 1;
  return S.pr.affected[id] ? 3 : 0;
}

function assignTiers(edges) {
  assignLevels();
  return;
  const dist = graphDistances(edges);
  const n = G.methods.size;
  for (const m of G.methods.values()) {
    let t;
    const dd = dist.has(m.id) ? dist.get(m.id) : Infinity;
    if (!S.focus) t = n <= 10 ? 1 : 0;
    else if (dd === 0) t = G.boxes.has(S.focus) ? 1 : 2;
    else if (dd === 1) t = 1;
    else t = 0;
    if (m.pinned) t = Math.max(t, 1);
    const sig = significance(m.id);
    if (sig >= 3) t = Math.max(t, 1);
    if (sig >= 12 && (!S.focus || dd <= 1)) t = Math.max(t, 2);
    t = Math.max(0, Math.min(3, t + m.bias));
    m.tier = TIERS[t];
  }
}

// ---------------------------------------------------------------- fidelity
// Three independent things: the camera (position, magnification), the fidelity of each
// card (how much it says), and focus (which cards deserve more). A level is a different
// answer, not more of the same: what it is for -> what it takes, changes and starts ->
// how it decides -> the operations -> the code. Each level has its own type size in
// world units; in Auto a card takes the richest level whose text is readable at the
// current magnification, so zooming in reveals more exactly when there is room for it.
// Cards are sized to what they actually show (measured), never padded.
const FID = ['name', 'purpose', 'contract', 'behavior', 'implementation', 'source'];
const FID_LOD = ['name', 'gist', 'contract', 'flow', 'expr', 'source'];
// A card keeps roughly the same world footprint at every level; deeper levels set their
// text smaller in world units, so they only appear once magnification makes that text
// readable. Zooming in is then exploring one object whose inside gets richer, not a
// card that balloons and shoves its neighbours away.
const FID_FONT = [22, 22, 12.8, 7.8, 5.3, 3.9];
const FID_W = [240, 300, 320, 340, 360, 380];
const FID_MAXH = [64, 230, 300, 900, 380, 380];
const READ_UP = 11.5, READ_DOWN = 9.8;
// A level chosen explicitly (Manual, a pin, or the focus boost) may be richer than the
// current magnification can show; such a card is scaled up once, when the choice is
// made, so its text is readable right away. Zooming never rescales it afterwards.
const cLevel = (n) => (n.kind === 'concept' ? Math.min(n.fid ?? 0, 3) : (n.fid ?? 2));
const fontOf = (n) => FID_FONT[cLevel(n)] * (n.k || 1); // on-screen px to gain / keep a level (hysteresis)
function autoLevel(cur) {
  const z = S.cam.z;
  let L = 0;
  for (let i = FID.length - 1; i > 0; i--) {
    const need = i <= (cur ?? -1) ? READ_DOWN : READ_UP;
    if (FID_FONT[i] * z >= need) { L = i; break; }
  }
  return L;
}
function levelFor(m) {
  if (m.fix != null) return m.fix;
  const base = S.detail === 'manual' ? S.fid : autoLevel(m.fid);
  if (S.scope !== 'focus' || !S.focus) return base;
  const inFocus = S.focus === m.id || (G.boxes.has(S.focus) && G.methods.get(m.id)?.cls === S.focus);
  return inFocus ? Math.min(5, base + 1) : Math.max(0, Math.min(base - 1, 2));
}
const TIER_OF = ['stub', 'stub', 'contract', 'flow', 'flow', 'source'];
function assignLevels() {
  let changed = false;
  const scale = (n, L, prev) => {
    const explicit = n.fix != null || S.detail === 'manual' || L > autoLevel(prev);
    const FL = FID_FONT[n.kind === 'concept' ? Math.min(L, 3) : L];
    if (!explicit) n.k = 1;
    else if (L !== prev || S.rescale || n.k == null) n.k = Math.round(100 * Math.max(1, READ_UP / (FL * S.cam.z))) / 100;
  };
  for (const m of G.methods.values()) {
    const L = levelFor(m), prev = m.fid, k0 = m.k;
    scale(m, L, prev);
    if (L !== prev || m.k !== k0) { m.fid = L; changed = true; }
    m.tier = TIER_OF[L];
  }
  for (const b of G.boxes.values()) {
    if (b.kind !== 'concept') continue;
    const L = conceptLevel(b), prev = b.fid, k0 = b.k;
    scale(b, L, prev);
    if (L !== prev || b.k !== k0) { b.fid = L; changed = true; }
  }
  S.rescale = false;
  return changed;
}
// measured content heights: rendered off-screen at the level's width and type size
const measureCache = new Map();
let measureEl = null;
function measurer() {
  if (!measureEl) { measureEl = document.createElement('div'); measureEl.className = 'card measuring'; measureEl.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;height:auto;'; nodesEl.appendChild(measureEl); }
  return measureEl;
}
// Behavior regions widen with branch nesting (lanes sit side by side).
function cardW(m, L) {
  if (L !== 3) return FID_W[L];
  const d = mData(m.id);
  if (!d) return FID_W[L];
  if (m._spanFor !== d) { m._spanFor = d; m._span = regionSpan(storyOf(m, d)); }
  return Math.round(FID_W[L] * Math.min(2.6, 1 + 0.55 * (m._span - 1)));
}

function measureCard(m, L) {
  const d = mData(m.id);
  const k = `${m.id}|${L}|${[...S.rgOpen].filter((x) => x.startsWith(m.id + '|')).join(',')}|${!!d}|${S.pr?.head || ''}|${S.view}|${d?.purpose?.steps?.length || 0}|${JSON.stringify(m.sx || {})}`;
  if (measureCache.has(k)) return measureCache.get(k);
  let h;
  if (L === 5) h = 40 + 15.5 * ((d?.lines || 10) + (S.pr ? 6 : 0)) / (14 / FID_FONT[5]) + 12;
  else {
    measurer();
    measureEl.style.width = `${cardW(m, L)}px`;
    measureEl.style.fontSize = `${FID_FONT[L]}px`;
    measureEl.className = `card measuring lod-${FID_LOD[L]}`;
    measureEl.innerHTML = cardHTML(m, d, FID_LOD[L], diffStatus(m.id));
    h = measureEl.scrollHeight + 4;
  }
  h = Math.max(L === 0 ? 34 : 48, Math.min(FID_MAXH[L], Math.ceil(h)));
  measureCache.set(k, h);
  return h;
}

function methodSize(m) {
  if (m.fid != null) return [Math.round(cardW(m, m.fid) * (m.k || 1)), Math.round(measureCard(m, m.fid) * (m.k || 1))];
  const d = mData(m.id);
  const nOps = d ? d.ops.filter((o) => !(o.attr_read || (o.k === 'READ' && o.assoc && !o.defs?.length) || (o.opaque && !o.defs?.length))).length : 6;
  const lines = d ? d.lines : 10;
  switch (m.tier) {
    case 'stub': return [240, 36];
    case 'contract': return d?.purpose?.steps.length ? [400, 44 + purposeH(d)] : [300, 92];
    case 'flow': return d?.purpose?.steps.length ? [480, 44 + purposeH(d)] : [500, 140];
    case 'source': return [620, Math.min(660, Math.max(150, 44 + 17 * (lines + (S.pr ? 6 : 0)) + 14))];
  }
}
function purposeH(d) {
  const P = d.purpose;
  let h = 30 + (P.aliases.length ? 20 * Math.ceil(Math.min(3, P.aliases.length) / 2) : 0);
  for (const x of P.steps.slice(0, 5)) h += 24 + 18 * (x.question ? x.branches.length : Math.min(3, x.effects.length));
  return h + (P.steps.length > 5 ? 18 : 0) + 8;
}
function contractRows(d) {
  const p = d.ports;
  const l = d.params.length + 1;
  const sm = d.summary || { writes: [], spawns: [], calls: [], external: [], throws: [] };
  const r = Math.min(6, sm.spawns.length + new Set(sm.calls.map((x) => x.target)).size + groupBy(sm.writes, (x) => x.model).size + sm.external.length + new Set(sm.throws.map((x) => x.exc)).size) + 1 + (d.returns.fields.length ? 1 : 0) + groupBy(p.writes, (o) => o.model || o.label).size + (p.reads.length ? 1 : 0) + p.spawns.length + p.emits.length +
    new Set(p.throws.map((o) => o.exc)).size + p.external.length + Math.min(5, new Set(p.calls.map((o) => o.target)).size) + (p.unknown ? 1 : 0);
  return { l, r };
}

// Grouping lenses: alternative regionings of the same components. A lens only
// changes which region a component sits in; it never adds or removes edges.
const LENSES = {
  folders: null,
  domain: {
    label: 'Domain (coupling clusters)',
    // deterministic groups from shared records, calls and jobs (server/domains.js)
    of: (b) => (S.domains?.of[b.id] || [])[0] || (b.kind === 'table' ? 'db' : '(ungrouped)'),
  },
  context: { label: 'Execution context', of: (b, e) => e?.lane || 'other' },
  namespace: { label: 'Namespace', of: (b) => (b.id.includes('::') ? b.id.split('::')[0] : '(top level)') },
  folders2: { label: 'Folders (nested)', of: (b, e) => (e?.files?.[0] || '').split('/').slice(0, -1).join('/') || '.' },
  transaction: {
    label: 'Transaction boundary',
    // where each component's behavior runs relative to database transactions:
    // inside one (directly, or called from inside), after commit, in a background
    // job, or outside any explicit transaction
    of: (b) => {
      const R = txnRoles();
      const roles = b.members.map((mid) => R.get(mid)).filter(Boolean);
      const pick = (k) => roles.find((r) => r.k === k);
      return (pick('txn') || pick('commit') || pick('async') || { label: '4 · outside transactions' }).label;
    },
  },
  ownership: {
    label: 'Data ownership',
    of: (b, e) => {
      const n = new Map();
      for (const mid of b.members) for (const o of mData(mid)?.ops || []) if (o.k === 'WRITE' && o.table) n.set(o.table, (n.get(o.table) || 0) + 1);
      if (n.size) return `writes ${[...n].sort((x, y) => y[1] - x[1])[0][0]}`;
      if (e?.table) return `writes ${e.table}`;
      return '(no persistent writes)';
    },
  },
};
LENSES.folders = LENSES.folders2; delete LENSES.folders2;
// Per visible method: its role relative to transactions, derived from the stories
// of the visible methods (a method that opens a transaction, or is called inside
// one, belongs to that transaction's region).
let _txnRolesKey = null, _txnRoles = new Map();
function txnRoles() {
  const key = [...G.methods.keys()].join(',') + (S.pr?.head || '');
  if (key === _txnRolesKey) return _txnRoles;
  const R = new Map();
  const set = (id, r) => { const cur = R.get(id); const rank = { txn: 0, commit: 1, async: 2 }; if (!cur || rank[r.k] < rank[cur.k]) R.set(id, r); };
  for (const id of G.methods.keys()) {
    const d = mData(id);
    if (!d) continue;
    const walk = (xs, txn) => {
      for (const n of xs) {
        if (n.t === 'block') {
          if (n.kind === 'txn') { const lbl = `1 · ${n.label.replace('.transaction', '')} transaction`; set(id, { k: 'txn', label: lbl }); walk(n.children, lbl); }
          else if (n.kind === 'commit') for (const c of n.children) c.target && set(c.target, { k: 'commit', label: '2 · after commit' });
          else walk(n.children, txn);
          continue;
        }
        if (txn && n.target && (n.kind === 'call' || n.kind === 'callback')) set(n.target, { k: 'txn', label: txn });
        if (n.kind === 'spawn' && n.target) set(n.target, { k: 'async', label: '3 · background jobs' });
        for (const c of n.commit || []) c.target && set(c.target, { k: 'commit', label: '2 · after commit' });
        for (const c of n.fx?.commit || []) c.target && set(c.target, { k: 'commit', label: '2 · after commit' });
      }
    };
    walk(d.story || [], null);
    if (eData(ownerOf(id))?.lane === 'job') set(id, { k: 'async', label: '3 · background jobs' });
  }
  _txnRolesKey = key; _txnRoles = R;
  return R;
}

function laneOf(b) {
  if (b.kind === 'concept') return LENSES[S.lens].of({ ...b, id: b.ent }, eData(b.ent));
  if (b.kind === 'table') return 'db';
  if (b.kind === 'external') return 'external';
  return LENSES[S.lens].of(b, eData(b.id));
}
function laneName(l) {
  if (S.lens === 'context' || l === 'db' || l === 'external') return (LANES.find((x) => x[0] === l) || [0, l])[1];
  if (S.lens === 'transaction') return l.replace(/^\d · /, '');
  if (S.lens === 'folders') { const n = S.dirs?.[l]; return `${l.split('/').pop()}/${n ? `  · ${n} files` : ''}`; }
  return l;
}
function laneOrder(a, b) {
  const fixed = (l) => (l === 'db' ? 2 : l === 'external' ? 3 : (l.startsWith('(') ? 1 : 0));
  if (S.lens === 'context') return laneIndex(a) - laneIndex(b);
  return fixed(a) - fixed(b) || a.localeCompare(b);
}

const COLGAP = 150, LANEGAP = 46, LANEPAD = 44, STACKGAP = 26, CLSPAD = 10, CLSHEAD = 32, MEMGAP = 10;
// Top-down layering: rows are call depth (entry points on top, then what they
// call, down to data and external systems); groups of the active lens are
// vertical bands across those rows. Generic: depth comes from the call graph.
const ROWGAP = 90, BANDGAP = 40, BANDPAD = 24, CELLGAP = 24;
// Lenses whose groups are peers (domains) use vertical bands under top-down layers;
// lenses with a natural top-to-bottom order (execution context, folders as a tree,
// transaction boundary) stack their groups as rows.
function isVertical() { return S.orient ? S.orient === 'v' : S.lens === 'domain'; }
function syncOrient() { const b = $('#orient'); if (b) { b.textContent = isVertical() ? '↓ Top-down' : '→ Left-right'; b.title = 'Layout direction (O)'; } }
function layoutVertical(boxes, cols) {
  const lanes = [...new Set(boxes.map((b) => b.lane))].sort(laneOrder);
  const cell = groupBy(boxes, (b) => `${b.lane}|${b.col}`);
  // a crowded cell wraps into rows of up to 3 boxes
  const cellSize = new Map();
  for (const [k, bs] of cell) {
    const per = bs.length > 4 ? 3 : bs.length > 1 ? 2 : 1;
    let w = 0, h = 0, rowW = 0, rowH = 0;
    bs.forEach((b, i) => {
      if (i % per === 0 && i) { w = Math.max(w, rowW - CELLGAP); h += rowH + CELLGAP; rowW = 0; rowH = 0; }
      b.cx = rowW; b.cy = h; rowW += b.w + CELLGAP; rowH = Math.max(rowH, b.h);
    });
    cellSize.set(k, { w: Math.max(w, rowW - CELLGAP), h: h + rowH });
  }
  const bandW = new Map(lanes.map((l) => [l, Math.max(260, ...cols.map((c) => cellSize.get(`${l}|${c}`)?.w || 0))]));
  const rowH = new Map(cols.map((c) => [c, Math.max(0, ...lanes.map((l) => cellSize.get(`${l}|${c}`)?.h || 0))]));
  const rowY = new Map(); let y = BANDPAD + 34;
  for (const c of cols) { rowY.set(c, y); y += rowH.get(c) + ROWGAP; }
  const totalH = y - ROWGAP + BANDPAD;
  S.laneRects = []; let x = 0;
  for (const l of lanes) {
    const bw = bandW.get(l) + 2 * BANDPAD;
    for (const c of cols) {
      const bs = cell.get(`${l}|${c}`) || [];
      const cs = cellSize.get(`${l}|${c}`);
      for (const b of bs) { b.x = x + BANDPAD + (bandW.get(l) - cs.w) / 2 + b.cx; b.y = rowY.get(c) + b.cy; }
    }
    S.laneRects.push({ lane: l, x, y: 0, w: bw, h: totalH });
    x += bw + BANDGAP;
  }
  for (const m of G.methods.values()) { const b = G.boxes.get(m.cls); m.x = b.x + m.dx; m.y = b.y + m.dy; }
}

function layout(edges) {
  assignTiers(edges);
  // sizes
  for (const b of G.boxes.values()) {
    if (b.kind === 'class') {
      // the header is part of the same object: its type scales with the members' fidelity
      b.hf = Math.round(10 * Math.max(3, ...b.members.map((x) => fontOf(G.methods.get(x)) * 0.72))) / 10;
      let w = 220, h = Math.round(b.hf * 2.3 + 4);
      b.members.sort((x, y) => G.methods.get(x).order - G.methods.get(y).order);
      for (const mid of b.members) {
        const m = G.methods.get(mid);
        [m.w, m.h] = methodSize(m);
        m.dx = CLSPAD; m.dy = h; h += m.h + MEMGAP;
        w = Math.max(w, m.w + 2 * CLSPAD);
      }
      b.w = w; b.h = h + CLSPAD - MEMGAP + 4;
    } else if (b.kind === 'table') {
      const cols = (b.columns || []).length || 4;
      b.w = 250; b.h = 44 + Math.ceil(Math.min(cols, 24) / 2) * 15 + 10;
    } else if (b.kind === 'concept') {
      [b.w, b.h] = conceptSize(b);
    } else { b.w = 230; b.h = 64; }
  }
  // columns and lanes, in stable order
  const boxes = [...G.boxes.values()].sort((a, b) => a.order - b.order);
  for (const b of boxes) b.lane = laneOf(b);
  // folder tree: a collapsed folder becomes one compact row of class chips
  for (const b of boxes) {
    b.folded = false;
    if (S.lens !== 'folders' || !S.folded?.size) continue;
    const parts = b.lane.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const pre = parts.slice(0, i).join('/');
      if (S.folded.has(pre)) { b.lane = pre; b.folded = true; break; }
    }
    if (b.folded && b.kind === 'class') { b.w = 170; b.h = 34; }
  }
  const cols = [...new Set(boxes.map((b) => b.col))].sort((a, b) => a - b);
  if (isVertical()) return layoutVertical(boxes, cols);
  // a tall (lane, column) stack wraps into sub-columns so fan-outs stay compact
  const cell = groupBy(boxes, (b) => `${b.lane}|${b.col}`);
  const colW = new Map(cols.map((c) => [c, 0]));
  for (const [, bs] of cell) {
    const k = bs.length > 8 ? 3 : bs.length > 3 ? 2 : 1;
    const mw = Math.max(...bs.map((b) => b.w));
    bs.forEach((b, i) => { b.sub = i % k; b.subW = mw; });
    colW.set(bs[0].col, Math.max(colW.get(bs[0].col), k * mw + (k - 1) * 30));
  }
  const colX = new Map(); let x = 0;
  for (const c of cols) { colX.set(c, x); x += colW.get(c) + COLGAP; }
  const lanes = [...new Set(boxes.map((b) => b.lane))].sort(laneOrder);
  const laneY = new Map(); let y = 0;
  S.laneRects = [];
  const totalW = Math.max(400, x - COLGAP) + 2 * 60;
  for (const l of lanes) {
    let lh = 0;
    for (const c of cols) {
      const bs = cell.get(`${l}|${c}`) || [];
      const k = Math.max(1, ...bs.map((b) => b.sub + 1));
      const sh = new Array(k).fill(0);
      const used = k * (bs[0]?.subW || 0) + (k - 1) * 30;
      for (const b of bs) {
        b.x = colX.get(c) + (colW.get(c) - used) / 2 + b.sub * (b.subW + 30) + (b.subW - b.w) / 2;
        b.y = y + LANEPAD + sh[b.sub]; sh[b.sub] += b.h + STACKGAP;
      }
      lh = Math.max(lh, ...sh.map((h) => h - STACKGAP));
    }
    S.laneRects.push({ lane: l, x: -60, y, w: totalW, h: lh + LANEPAD + 30 });
    laneY.set(l, y);
    y += lh + LANEPAD + 30 + LANEGAP;
  }
  for (const m of G.methods.values()) { const b = G.boxes.get(m.cls); m.x = b.x + m.dx; m.y = b.y + m.dy; }
}

// ------------------------------------------------------------------ render
let EDGES = [];
async function relayout({ fit = false, anchor = S.focus } = {}) {
  // make sure every visible method is loaded in each revision we show
  await Promise.all([...G.methods.keys()].map(loadMethodAllRevs));
  // table metadata
  for (const b of G.boxes.values()) if (b.kind === 'table' && !b.columns) {
    const t = await api('table', { name: b.id.slice(6), rev: headRev() }).catch(() => null);
    b.columns = t?.columns || [];
  }
  const before = anchorScreen(anchor);
  EDGES = computeEdges();
  layout(EDGES);
  $('#empty').style.display = G.boxes.size ? 'none' : '';
  if (fit) {
    // bounded: fit, re-pick levels for the new magnification, fit once more
    fitAll(false);
    if (assignLevels()) { EDGES = computeEdges(); layout(EDGES); fitAll(false); }
  } else if (before) {
    const p = nodeRect(anchor);
    if (p) { S.cam.x = before.sx - p.x * S.cam.z; S.cam.y = before.sy - p.y * S.cam.z; }
  }
  world.classList.add('anim');
  applyCamera();
  renderAll();
  edgeG.style.opacity = 0;
  clearTimeout(relayout.t);
  $('#labels').style.opacity = 0;
  relayout.t = setTimeout(() => { world.classList.remove('anim'); drawEdges(); edgeG.style.opacity = 1; renderExplode(); renderMapLabels(); $('#labels').style.opacity = 1; }, 360);
  writeHash();
  renderPanel();
  updateCrumbs();
  scheduleFidelity(); // settles levels for the final camera (no fit, so it converges)
}
function anchorScreen(id) {
  const r = id && nodeRect(id);
  return r ? { sx: r.x * S.cam.z + S.cam.x, sy: r.y * S.cam.z + S.cam.y } : null;
}
function nodeRect(id) {
  const n = G.methods.get(id) || G.boxes.get(id);
  return n && n.x != null ? { x: n.x, y: n.y, w: n.w, h: n.h } : null;
}

function applyCamera() {
  const mk = document.getElementById('arr');
  if (mk) { const s = 7 / S.cam.z; mk.setAttribute('markerWidth', s); mk.setAttribute('markerHeight', s); }
  world.style.transform = `translate(${S.cam.x}px, ${S.cam.y}px) scale(${S.cam.z})` + (S.explode ? explodeTilt() : '');
  $('#zoomlbl').textContent = `${Math.round(S.cam.z * 100)}%`;
  let g = 24 * S.cam.z; while (g < 14) g *= 4; // keep grid dots apart when zoomed out
  stage.style.backgroundSize = `${g}px ${g}px`;
  stage.style.backgroundPosition = `${S.cam.x}px ${S.cam.y}px`;
}

// LOD from projected size. Each LOD needs ~N characters per line to be legible.
const LODS = [['source', 82], ['expr', 64], ['flow', 46], ['contract', 34], ['gist', 20], ['name', 14]];
// richest LOD a footprint may reach by zooming, and its "native" LOD. Going beyond
// native needs comfortably large text (zooming in on purpose), not merely legible text.
const TIERCAP = { stub: 3, contract: 2, flow: 0, source: 0 };
const NATIVE = { stub: 5, contract: 3, flow: 2, source: 0 };
const BASEFS = 14, MINPX = 7.5, UPGRADEPX = 11.5;
// Level of detail follows the camera only when zooming out (things too small to read
// compress). Zooming in magnifies what is there; more detail is asked for explicitly
// (Alt/Option+scroll, double-click, [ and ]).
// Detail may lag the camera, but never by more than 3x: past that, magnified
// shapes with nothing readable in them are just empty boxes.
function lodZ() { return Math.min(S.cam.z, Math.max(S.detailZ, S.cam.z / 3)); }
function pickLOD(w, tier, z) {
  for (let i = TIERCAP[tier]; i < LODS.length; i++) {
    const [lod, chars] = LODS[i];
    const fs = Math.min(i >= 4 ? 22 : BASEFS, w / (chars * 0.62));
    if (fs * z >= (i < NATIVE[tier] ? UPGRADEPX : MINPX)) return [lod, fs];
  }
  // a card that is big on screen never goes blank: it keeps at least its gist
  if (w * S.cam.z > 150) return ['gist', Math.min(22, w / (LODS[4][1] * 0.62))];
  return ['block', Math.min(BASEFS * 1.6, w / 10)];
}

function renderAll() {
  const z = S.cam.z;
  stage.classList.toggle('tracing', !!S.trace);
  // lanes
  lanesEl.innerHTML = '';
  for (const r of S.laneRects || []) {
    const el = document.createElement('div');
    el.className = `lane ${S.lens === 'context' || r.lane === 'db' || r.lane === 'external' ? r.lane : 'other'}`;
    el.dataset.path = r.lane;
    Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    const fold = S.lens === 'folders' ? `<span class="fold">${S.folded?.has(r.lane) ? '▸' : '▾'}</span>` : '';
    el.innerHTML = `<div class="lname" data-fold="${esc(r.lane)}">${fold}${esc(laneName(r.lane))}</div>`;
    lanesEl.appendChild(el);
  }
  if (S.lens === 'folders') renderFolderFrames();
  scaleLaneLabels();
  const seen = new Set();
  for (const b of G.boxes.values()) { seen.add(b.id); renderBox(b); }
  for (const m of G.methods.values()) { seen.add(m.id); renderCard(m); }
  for (const el of $$('[data-node]', nodesEl)) if (!seen.has(el.dataset.node)) el.remove();
}
function scaleLaneLabels() {
  const s = Math.max(1, Math.min(6, 1 / S.cam.z));
  for (const el of $$('.lane .lname', lanesEl)) { el.style.transform = `scale(${s})`; if (isVertical()) { el.style.maxWidth = `${el.parentElement.offsetWidth / s - 24}px`; el.style.overflow = 'hidden'; el.style.textOverflow = 'ellipsis'; el.style.whiteSpace = 'nowrap'; el.style.display = 'block'; } }
  // folder lens: deep folder names fade out as you zoom out, enclosing folders fade in
  // label the smallest folder regions that are still big enough to read on screen;
  // as you zoom out, children get too small and their enclosing folder takes over
  if (S.lens === 'folders') {
    const MIN = 56;
    const labeled = [];
    for (const el of $$('.lane', lanesEl)) {
      const on = el.offsetHeight * S.cam.z >= MIN || S.folded?.has(el.dataset.path);
      el.querySelector('.lname').style.opacity = on ? 1 : 0;
      if (on) labeled.push(el.dataset.path);
    }
    const frames = $$('.folder', lanesEl).sort((a, b) => b.dataset.path.length - a.dataset.path.length);
    for (const el of frames) {
      const p = el.dataset.path;
      const on = el.offsetHeight * S.cam.z >= MIN && !labeled.some((q) => q && q.startsWith(p + '/'));
      const f = el.querySelector('.fname');
      f.style.opacity = on ? 1 : 0;
      f.style.transform = `scale(${Math.max(1, Math.min(12, 1 / S.cam.z))})`;
      el.style.borderColor = on ? 'rgba(29,34,48,.4)' : '';
      if (on) labeled.push(p);
    }
  }
}

// Nested folder frames: every ancestor directory of a visible file becomes an
// enclosing region, so zooming out reveals the containing folder, then its parent.
function renderFolderFrames() {
  const rects = (S.laneRects || []).filter((r) => r.lane !== 'db' && r.lane !== 'external');
  const prefixes = new Map();
  const maxDepth = Math.max(0, ...rects.map((r) => r.lane.split('/').length));
  for (const r of rects) {
    const parts = r.lane.split('/');
    for (let i = 1; i < parts.length; i++) {
      const pre = parts.slice(0, i).join('/');
      if (!prefixes.has(pre)) prefixes.set(pre, []);
      prefixes.get(pre).push(r);
    }
  }
  for (const [pre, rs] of [...prefixes].sort((a, b) => a[0].length - b[0].length)) {
    const depth = pre.split('/').length;
    const pad = 14 * (maxDepth - depth);
    const y0 = Math.min(...rs.map((r) => r.y)) - pad - 34, y1 = Math.max(...rs.map((r) => r.y + r.h)) + pad;
    const x0 = Math.min(...rs.map((r) => r.x)) - pad, x1 = Math.max(...rs.map((r) => r.x + r.w)) + pad;
    const el = document.createElement('div');
    el.className = 'folder';
    el.dataset.path = pre;
    Object.assign(el.style, { left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
    const n = S.dirs?.[pre];
    el.innerHTML = `<div class="fname" data-fold="${esc(pre)}"><span class="fold">▾</span>${esc(pre)}/${n ? `  · ${n} files` : ''}</div>`;
    lanesEl.insertBefore(el, lanesEl.firstChild);
  }
}

function nodeEl(id, cls) {
  let el = nodesEl.querySelector(`[data-node="${CSS.escape(id)}"]`);
  if (!el) { el = document.createElement('div'); el.dataset.node = id; el.className = cls; nodesEl.appendChild(el); }
  return el;
}
function place(el, n) { Object.assign(el.style, { left: `${n.x}px`, top: `${n.y}px`, width: `${n.w}px`, height: `${n.h}px` }); }

function boxCollapsed(b) { return b.kind === 'class' && (b.folded || b.w * S.cam.z < 95 || S.cam.z < 0.2); }

function renderBox(b) {
  if (b.kind !== 'class') return renderLeafBox(b);
  const el = nodeEl(b.id, 'cls');
  el.style.zIndex = 1;
  place(el, b);
  const e = eData(b.id);
  const total = e ? e.members.length : 0;
  const hidden = total - b.members.length;
  const collapsed = boxCollapsed(b);
  const st = S.pr ? (S.pr.entities[b.id] === 'added' ? 'st-added' : S.pr.classChanges[b.id] ? 'st-changed' : '') : '';
  el.className = `cls ${collapsed ? 'collapsed' : ''} ${S.focus === b.id ? 'focus' : ''} ${st}`;
  const key = `${collapsed}|${hidden}|${b.w}|${b.h}|${b.hf}|${S.cam.z < 0.12}`;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  const kind = e ? (e.ar ? 'model' : e.kind) : 'class';
  const nm = b.id.split('::').pop();
  const fsz = Math.min(b.h * 0.3, 18 / S.cam.z, (b.w * 0.9) / Math.max(4, nm.length * 0.62));
  el.innerHTML = `<div class="ch" data-act="focusbox" style="font-size:${b.hf || 12}px;height:${Math.round((b.hf || 12) * 2.3)}px"><span class="kind">${esc(kind)}</span><span>${esc(b.id)}</span>${hidden > 0 ? `<span class="hidden" data-act="hidden" title="Members not on canvas (selective exploration)">+${hidden} hidden</span>` : ''}</div>
    <div class="block" data-act="focusbox" title="${esc(b.id)}" style="font-size:${fsz}px">${esc(nm)}</div>`;
}

function renderLeafBox(b) {
  const el = nodeEl(b.id, 'card');
  place(el, b);
  el.style.zIndex = 2;
  if (b.kind === 'concept') return renderConceptBox(b, el);
  const [lod, fs] = pickLOD(b.w, 'stub', lodZ());
  el.style.fontSize = `${fs}px`;
  b._fs = fs;
  el.className = `card ${b.kind === 'table' ? 'table' : 'external'} lod-${lod} ${S.focus === b.id ? 'focus' : ''}`;
  const written = new Set(), read = new Set();
  for (const m of G.methods.keys()) for (const o of mData(m)?.ops || []) if (`table:${o.table}` === b.id) (o.k === 'WRITE' ? written : read).add(...(o.attrs?.length ? o.attrs : [o.attr || '*']));
  const key = `${lod}|${[...written]}|${[...read]}`;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  if (b.kind === 'table') {
    el.innerHTML = `<div class="hd" data-act="focusbox"><span>⛁</span><span class="nm">${esc(b.id.slice(6))}</span><span class="lod">table</span></div>
      ${lod === 'name' || lod === 'block' ? '' : `<div class="body"><div class="cols">${(b.columns || []).slice(0, 24).map((c) => `<div class="col ${written.has(c) ? 'w' : read.has(c) ? 'r' : ''}">${written.has(c) ? '✎ ' : ''}${esc(c)}</div>`).join('')}</div></div>`}`;
  } else {
    el.innerHTML = `<div class="hd" data-act="focusbox"><span>⇄</span><span class="nm">${esc(b.id.slice(4))}</span><span class="lod">external</span></div><div class="body muted" style="padding:.4em .7em;font-size:.85em">outside repository · not analyzed</div>`;
  }
}

function diffStatus(id) {
  if (!S.pr) return '';
  const d = S.pr.methods[id];
  if (d && d.status !== 'moved') return d.status;
  if (S.pr.affected[id]) return 'affected';
  return '';
}

function renderCard(m) {
  const el = nodeEl(m.id, 'card');
  const b = G.boxes.get(m.cls);
  const hide = b && boxCollapsed(b);
  el.style.display = hide ? 'none' : '';
  if (hide) return;
  place(el, m);
  el.style.zIndex = 3;
  const L = m.fid ?? 2;
  const tiny = fontOf(m) * S.cam.z < 5.5; // too small to read anything: a labeled block
  const lod = tiny ? 'block' : FID_LOD[L], fs = fontOf(m);
  const st = diffStatus(m.id);
  const ghost = S.pr && ((S.view === 'after' && st === 'removed') || (S.view === 'before' && st === 'added'));
  el.className = `card lod-${lod} fid-${FID[L]} ${m.fix != null ? 'fixed' : ''} ${S.trace ? (onTrace(m.id) ? 'on-trace' : 'off-trace') : ''} ${S.focus === m.id ? 'focus' : ''} ${m.pinned ? 'pinned' : ''} ${st ? 'st-' + st : ''} ${ghost ? 'ghost' : ''}`;
  el.style.fontSize = `${fs}px`;
  const vh = S.valueHL && S.valueHL.method === m.id ? [...S.valueHL.ops].join(',') : '';
  const key = `${lod}|${m.tier}|${S.view}|${S.projection}|${vh}|${S.selPort?.node === m.id ? S.selPort.port : ''}|${!!mData(m.id)}|${m.w}x${m.h}|${JSON.stringify(m.sx || {})}${m.sxMinor ? 'M' : ''}|${S.pr?.head || ''}|${S.trace?.key || ''}`;
  if (el.dataset.key === key) return;
  const scroll = $('.body', el)?.scrollTop || 0;
  el.dataset.key = key;
  el.classList.toggle('enter', !!el.dataset.lod && el.dataset.lod !== lod);
  el.dataset.lod = lod;
  const d = mData(m.id);
  // keep the reader's place in a scrolled code region across unrelated re-renders
  const prevBody = el.querySelector('.body');
  if (prevBody?.scrollTop) m.scrollY = prevBody.scrollTop;
  el.innerHTML = cardHTML(m, d, lod, st);
  if (m.scrollY && (lod === 'source' || lod === 'expr')) { const b2 = el.querySelector('.body'); if (b2) b2.scrollTop = m.scrollY; }
  if (lod === 'source') fillSource(el, m, d);
  const body = $('.body', el); if (body) { body.scrollTop = scroll; body.addEventListener('scroll', scheduleEdges, { passive: true }); }
}

function cardHTML(m, d, lod, st) {
  const name = shortName(m.id);
  const badge = st ? `<span class="chg-badge">${st}</span>` : '';
  if (!d) return `<div class="hd"><span class="nm">${esc(name)}</span></div>`;
  const sm = d.summary || { spawns: [], writes: [], external: [], throws: [] };
  const effects = `<span class="fx">${[
    d.ports.spawns.length + sm.spawns.length ? '<i class="fxd spawn" title="spawns async work"></i>' : '',
    d.ports.writes.length + sm.writes.length ? '<i class="fxd write" title="writes persistent state"></i>' : '',
    d.ports.external.length + sm.external.length ? '<i class="fxd ext" title="external request"></i>' : '',
    d.ports.throws.length + sm.throws.length ? '<i class="fxd throw" title="raises"></i>' : '',
    d.ports.unknown ? `<i class="fxd unk" title="${d.ports.unknown} unresolved operations"></i>` : '',
  ].join('')}</span>`;
  const lodLbl = { source: 'source', expr: '', flow: '', contract: '', gist: '', name: '', block: '' }[lod];
  const tools = lod === 'name' || lod === 'block' || lod === 'gist' ? '' :
    `<span class="tools"><span class="tool" data-act="lodm" title="Less detail here ( [ )">−</span><span class="tool" data-act="lodp" title="More detail here ( ] )">+</span><span class="tool" data-act="pin" title="Pin (P)">⌖</span><span class="tool" data-act="close" title="Remove from canvas">×</span></span>`;
  const ent = entryLabel(m.id)?.label;
  const entChip = ent ? `<span class="entry k-${ent.kind}" title="${ent.convention ? 'route by Rails convention' : ''}">${esc(ent.text)}</span>` : '';
  const head = `<div class="hd" data-act="focus"><span class="nm" title="${esc(m.id)}">${esc(name)}</span>${entChip}${d.visibility !== 'public' ? `<span class="vis">${d.visibility}</span>` : ''}${effects}${badge}${lodLbl ? `<span class="lod">${lodLbl}</span>` : ''}${tools}</div>`;
  if (lod === 'block') return `<div class="hd" data-act="focus"><span class="nm" title="${esc(m.id)}">${esc(name)}</span>${entChip}</div>`;
  if (lod === 'name') { const A0 = ann(m.id); return A0 ? head + `<div class="purpose name"><div class="phead ann">${gloss(A0.headline)}${annMark(A0)}</div></div>` : head + aiPending(m.id); }
  const why = (l) => d.purpose && d.purpose.steps.length ? purposeHTML(d, l) : storyCardHTML(m, d, l);
  if (lod === 'gist') return head + `<div class="body">${why('gist')}</div>`;
  if (lod === 'contract') return head + `<div class="body">${why('contract')}</div>`;
  if (lod === 'flow') return head + `<div class="body">${regionHTML(storyOf(m, d), { mid: m.id, open: S.rgOpen, ann, gloss, title: ann(m.id)?.headline || '', pending: ANN.get(m.id)?.pending, registeredAs: d.registeredAs })}</div>`;
  if (lod === 'expr') return head + `<div class="body">${flowHTML(m, d, true)}</div>`;
  return head + `<div class="body"><div class="src">loading source…</div></div>`;
}

// "What it does": headline, the names it works with, and its steps with what each
// changes or starts. Built server-side from the IR (server/purpose.js).
// ---- semantic annotations (Haiku, lazy, cached by source+dependency fingerprint) ----
// Zoom/pan only ever reads the cache (mode=cached). Generation happens on explicit
// actions: opening a method, focusing a card, or the card's "explain" control.
const ANN = new Map(); // id -> annotation | {missing} | {pending} | {error}
async function loadAnn(id, generate = false) {
  const cur = ANN.get(id);
  if (cur && (cur.headline || cur.pending || (cur.error && !generate) || (cur.missing && !generate))) return cur;
  ANN.set(id, { ...(cur || {}), pending: generate });
  if (generate) { measureCache.clear(); annRelayoutSoon(); }
  if (generate && !PRIMER?.product && !PRIMER?.error) await loadPrimer(true); // summaries build on it
  const a = await api('annotate', { id, rev: headRev(), mode: generate ? 'generate' : 'cached' }).catch((e) => ({ error: String(e) }));
  ANN.set(id, a);
  if (a.headline) { measureCache.clear(); annRelayoutSoon(); }
  else if (generate && a.error) { renderPanel(); if (!loadAnn.warned) { loadAnn.warned = true; toast(a.error === 'no-credentials' ? 'Summaries need Anthropic credentials (ant auth login); showing static analysis only' : `Summary unavailable: ${a.error}`); } }
  return a;
}
let annT = null;
function annRelayoutSoon() { clearTimeout(annT); annT = setTimeout(() => relayoutAt(lastPointer), 120); }
function wantAnn(ids, generate) { for (const id of ids) if (id && G.methods.has(id)) loadAnn(id, generate); }
const ann = (id) => { const a = ANN.get(id); return a?.headline ? a : null; };
// Shown while Claude writes a summary, so it is clear which text is AI-written and which is static analysis.
const aiPending = (id) => (ANN.get(id)?.pending ? `<div class="aipend"><span class="amark">✦</span>writing summary…</div>` : '');
function annMark(a) {
  const ev = (a.evidence || []).map((e) => `${e.file}:${e.line} ${e.claim}`).join('\n');
  return `<span class="amark" title="Summary by ${esc(a.model || 'Claude')} from the code below. ${esc(ev)}${a.unsure ? `\nUnsure: ${esc(a.unsure)}` : ''}">✦</span>`;
}

function purposeHTML(d, lod) {
  const P = d.purpose;
  if (!P) return '';
  const ty = (x) => x.type ? `<span class="pty${x.guess === 'callers' ? ' known' : ''}" data-meaning="${esc(x.type)}" title="${x.guess === 'callers' ? `What is this? (type from what callers pass: ${esc((x.callers || []).join(', ') || 'association')})` : 'What is this? (type guessed from the name)'}">${esc(x.type.split('::').pop())}${x.many ? 's' : ''}${x.guess === 'callers' ? '' : '?'}</span>` : '';
  const A = ann(d.id);
  const role = (name) => A?.inputs?.find((x) => x.name === name)?.role;
  const head = A
    ? `<div class="phead ann">${gloss(A.headline)}${annMark(A)}</div>`
    : ANN.get(d.id)?.pending ? aiPending(d.id) + `<div class="phead">${esc(P.headline.split(' · ')[0])}</div>`
    : `<div class="phead">${esc(P.headline.split(' · ')[0])}${P.inputs[0] ? ` <span class="pin">${esc(P.inputs[0].name)}</span>${ty(P.inputs[0])}` : ''}</div>`;
  if (lod === 'gist' && A) {
    return `<div class="purpose gist">${head}<div class="pexpl ai">${gloss(A.summary || A.plain || '')}</div></div>`; // tier 1: one sentence
  }
  if (lod === 'gist') {
    const names = P.steps.filter((x) => x.name).map((x) => esc(x.name));
    return `<div class="purpose gist">${head}${names.length ? `<div class="psteps-g">${names.slice(0, 4).join(' <span class="parr">›</span> ')}${names.length > 4 ? ' …' : ''}</div>` : ''}</div>`;
  }
  const al = P.aliases.slice(0, 3).map((a) => `<span class="pal"><b>${esc(a.name)}</b>${ty(a)} = ${esc(a.from)}</span>`).join('');
  if (lod === 'contract') {
    // what it takes, what it changes now, what it starts for later, what it calls out to
    const all = P.steps.flatMap((x) => x.effects || []);
    const uniq = (xs) => xs.filter((e, i) => xs.findIndex((y) => y.text === e.text) === i);
    const now = uniq(all.filter((e) => e.kind === 'write'));
    const later = uniq(all.filter((e) => e.kind === 'spawn'));
    const ext = uniq(all.filter((e) => e.kind === 'external'));
    const decs = P.steps.filter((x) => x.question).length;
    const ins = P.inputs.filter((x) => x.name !== 'options' || P.inputs.length === 1);
    const sec = (label, cls, items) => items.length ? `<div class="csec"><span class="clbl ${cls}">${label}</span><div>${items.slice(0, 4).map((e) => `<div class="pfx">${esc(e.text.replace(/^later: /, ''))}</div>`).join('')}${items.length > 4 ? `<div class="pfx more">+${items.length - 4}</div>` : ''}</div></div>` : '';
    return `<div class="purpose contract">${head}${A ? `<div class="pexpl ai">${gloss(A.summary || A.plain || '')}</div>` : ''}
      ${ins.length ? `<div class="csec"><span class="clbl in">takes</span><div>${ins.map((x) => `<div class="pfx">${esc(x.name)}${ty(x)}${role(x.name) ? `<span class="prole"> ${esc(role(x.name))}</span>` : ''}</div>`).join('')}</div></div>` : ''}
      ${sec('changes', 'write', now)}${sec('later', 'spawn', later)}${sec('calls out', 'ext', ext)}
      ${decs ? `<div class="pfx more">${decs} decision${decs > 1 ? 's' : ''} inside</div>` : ''}</div>`;
  }
  const full = lod === 'flow';
  const fxRow = (e) => {
    const down = e.target && mData(e.target)?.purpose;
    const why = down ? down.steps.filter((x) => x.name).slice(0, 3).map((x) => x.name).join(', ') : '';
    return `<div class="pfx"><i class="fxd ${e.kind === 'external' ? 'ext' : e.kind}"></i>${esc(e.text)}${why ? `<span class="pwhy"> — ${esc(why)}</span>` : ''}</div>`;
  };
  const rows = P.steps.slice(0, full ? 12 : 5).map((x, i) => {
    if (x.question) {
      const br = x.branches.map((b) => `<div class="pbr"><span class="pwhen ${b.when}">${b.when}</span>${esc(b.items.join(', ') || '—')}${b.more ? ` +${b.more}` : ''}</div>`).join('');
      return `<div class="pstep"><span class="pn dec">◇</span><div><div class="pname">${esc(x.question)}</div>${br}</div></div>`;
    }
    const async = x.effects.length && x.effects.every((e) => e.kind === 'spawn');
    const cap = full ? 5 : 2;
    const fx = x.effects.slice(0, cap).map(fxRow).join('') + (x.effects.length > cap ? `<div class="pfx more">+${x.effects.length - cap} more</div>` : '');
    return `<div class="pstep"><span class="pn">${i + 1}</span><div><div class="pname">${esc(x.name || 'then')}${async ? '<span class="pasync">later</span>' : ''}</div>${fx}</div></div>`;
  }).join('');
  const conds = '';
  return `<div class="purpose">${head}${A ? `<div class="pexpl ai">${gloss(A.detail || A.explanation || '')}</div>` : ''}${al ? `<div class="paliases">${al}</div>` : ''}${conds}${rows}${P.steps.length > 5 || P.more ? `<div class="pfx more">+${P.steps.length - 5 + P.more} more steps</div>` : ''}</div>`;
}

// Gist: the contract compressed to its few most consequential facts, in large type,
// for the middle distance (too small for ports, too big for just a name).
function gistHTML(d) {
  const p = d.ports, sm = d.summary || { spawns: [], writes: [], calls: [], external: [], throws: [] };
  const row = (dot, html) => `<div class="g">${dot ? `<i class="fxd ${dot}"></i>` : '<i class="fxd" style="background:var(--c-data)"></i>'}<span>${html}</span></div>`;
  const lines = [];
  if (d.params.length) lines.push(row('', esc(d.params.map((x) => x.name).join(', '))));
  const spawns = [...p.spawns, ...sm.spawns];
  if (spawns.length) lines.push(row('spawn', spawns.length === 1 ? `<b>${esc(shortId(spawns[0].target || spawns[0].label))}</b>` : `<b>${spawns.length}</b> async jobs`));
  const writes = [...new Set([...p.writes, ...sm.writes].map((o) => shortModel(o.model || '?')))].filter((x) => x !== '?');
  if (writes.length) lines.push(row('write', `writes <b>${esc(writes.slice(0, 2).join(', '))}</b>${writes.length > 2 ? ` +${writes.length - 2}` : ''}`));
  const ext = [...p.external, ...sm.external];
  if (ext.length) lines.push(row('ext', esc([...new Set(ext.map((o) => o.external))].join(', '))));
  const calls = new Set([...p.calls, ...sm.calls].map((o) => o.target).filter((t) => t && ownerOf(t) !== d.owner));
  if (calls.size) lines.push(`<div class="g"><i class="fxd" style="background:var(--c-invoke)"></i><span>calls <b>${calls.size}</b> component${calls.size > 1 ? 's' : ''}</span></div>`);
  const thr = [...new Set([...p.throws, ...sm.throws].map((o) => o.exc))];
  if (thr.length) lines.push(row('throw', `raises ${esc(thr[0].split('::').pop())}${thr.length > 1 ? ` +${thr.length - 1}` : ''}`));
  if (!lines.length) lines.push(`<div class="g">returns ${esc(d.returns.kinds.join('|') || 'nil')}</div>`);
  return `<div class="gist">${lines.slice(0, 5).join('')}</div>`;
}

const groupBy = (arr, f) => { const mm = new Map(); for (const x of arr) { const k = f(x); if (!mm.has(k)) mm.set(k, []); mm.get(k).push(x); } return mm; };
const portsAttr = (ops) => `data-ports="${ops.map((o) => `op:${o.i ?? o}`).join(' ')}"`;

function portDiffClass(m, kind, key) {
  if (!S.pr || S.view !== 'diff') return '';
  const a = pm(m.id, S.pr.base), b = pm(m.id, S.pr.head);
  if (!a || !b) return '';
  const has = (d) => {
    const p = d.ports;
    switch (kind) {
      case 'param': return d.params.some((x) => x.name === key);
      case 'field': return d.returns.fields.includes(key);
      case 'write': return p.writes.some((o) => (o.model || o.label) === key.split('|')[0] && `${o.persist}` === key.split('|')[1]);
      case 'spawn': return p.spawns.some((o) => (o.target || o.label) === key);
      case 'call': return p.calls.some((o) => o.target === key);
      case 'throw': return p.throws.some((o) => o.exc === key);
      default: return true;
    }
  };
  const inA = has(a), inB = has(b);
  return inA && inB ? '' : inB ? 'add' : 'rem';
}

// The story of a method in the current view (merged base/head in PR diff view).
function storyOf(m, d) {
  if (S.pr && S.view === 'diff') {
    const a = pm(m.id, S.pr.base), b = pm(m.id, S.pr.head);
    if (a && b) return (m._merged && m._mergedKey === S.pr.head ? m._merged : (m._mergedKey = S.pr.head, m._merged = markCrossings(mergeStories(a.story || [], b.story || []))));
    if (a && !b) return (a.story || []).map((n) => ({ ...n, st: 'rem' }));
  }
  return d.story || [];
}

// Middle-zoom card: inputs on one row, then the behavioral story with as much
// opened as the card's on-screen size allows.
function storyCardHTML(m, d, lod) {
  const sel = (port) => (S.selPort?.node === m.id && S.selPort.port === port ? 'sel' : '');
  const fs = m._fs || 12;
  const story = storyOf(m, d);
  let top = '';
  if (lod !== 'gist' && S.focus === m.id) {
    const inputs = d.ops.filter((o) => o.k === 'INPUT');
    for (const x of d.params) {
      const op = inputs.find((o) => o.label === x.name);
      top += `<span class="port in ${sel('param:' + x.name)} ${portDiffClass(m, 'param', x.name)}" data-act="param" data-arg="${esc(x.name)}" ${op ? portsAttr([op]) : ''} title="parameter ${esc(x.kind)}: click to follow this value"><span class="dot"></span>${esc(x.name)}${x.kind === 'key' || x.kind === 'keyopt' ? ':' : ''}${op?.type ? `<span class="n">${esc(op.type)}</span>` : ''}</span>`;
    }
    top += `<span class="port in" data-act="callers" data-ports="in" title="Reveal callers"><span class="dot"></span>callers <span class="n">${d.callers.length}</span></span>`;
    if (d.ports.unknown) top += `<span class="port unknown" data-act="unknown" title="Operations whose target could not be resolved. Shown, not assumed irrelevant.">? ${d.ports.unknown}</span>`;
    top = `<div class="sin">${top}</div>`;
  }
  const T = S.trace;
  const hit = T ? (n) => n && (T.hit.has(n.src || `${m.id}:${n.op}`)) : null;
  return top + effectsHTML(story, { sel, hit, max: lod === 'gist' ? 4 : 6 });
}

function contractHTML(m, d) {
  const p = d.ports;
  const sel = (port) => (S.selPort?.node === m.id && S.selPort.port === port ? 'sel' : '');
  let L = '', R = '';
  const inputs = d.ops.filter((o) => o.k === 'INPUT');
  const params = [...d.params];
  if (S.pr && S.view === 'diff') { const a = pm(m.id, S.pr.base); for (const x of a?.params || []) if (!params.some((y) => y.name === x.name)) params.push({ ...x, removed: true }); }
  for (const x of params) {
    const op = inputs.find((o) => o.label === x.name);
    L += `<span class="port in ${sel('param:' + x.name)} ${x.removed ? 'rem' : portDiffClass(m, 'param', x.name)}" data-act="param" data-arg="${esc(x.name)}" ${op ? portsAttr([op]) : ''} title="parameter ${esc(x.kind)} — click to follow this value"><span class="dot"></span>${esc(x.name)}${x.kind === 'key' || x.kind === 'keyopt' ? ':' : ''}${op?.type ? `<span class="n">${esc(op.type)}</span>` : ''}</span>`;
  }
  if (d.ops.some((o) => o.k === 'INPUT' && o.source === 'http') || p.reads.length === 0 && false) L += '';
  L += `<span class="port in" data-act="callers" data-ports="in" title="Reveal callers"><span class="dot"></span>callers <span class="n">${d.callers.length}</span></span>`;
  const rets = d.ops.filter((o) => o.k === 'RETURN');
  R += `<span class="port ret ${sel('ret')}" data-act="consumers" data-arg="" ${portsAttr(rets)} data-ports2="ret" title="Return value — click to find consumers">returns ${esc(d.returns.kinds.join('|') || 'nil')}<span class="dot"></span></span>`;
  const fields = [...d.returns.fields];
  if (S.pr && S.view === 'diff') { const a = pm(m.id, S.pr.base); for (const f of a?.returns.fields || []) if (!fields.includes(f)) fields.push(f); }
  if (fields.length) R += `<span>${fields.map((f) => `<span class="port field ${sel('field:' + f)} ${portDiffClass(m, 'field', f)}" data-act="consumers" data-arg="${esc(f)}" data-ports="field:${esc(f)}" title="Return field — click to reveal only the consumers of :${esc(f)}">:${esc(f)}<span class="dot"></span></span>`).join('')}</span>`;
  for (const [model, ops] of groupBy(p.writes, (o) => o.model || o.label)) {
    for (const [persist, ops2] of groupBy(ops, (o) => o.persist || (o.dirty ? 'attr=' : 'write'))) {
      const attrs = [...new Set(ops2.flatMap((o) => o.attrs || []))];
      const sem = ops2[0].sem;
      const lc = d.lifecycle?.[ops2[0].i]?.length;
      const skipped = d.skipped?.[ops2[0].i]?.length;
      R += `<span class="port write ${portDiffClass(m, 'write', `${model}|${persist}`)}" data-act="write" data-arg="${ops2[0].i}" ${portsAttr(ops2)} title="${esc(ops2.map((o) => o.label).join(', '))}${sem ? `\nvalidations: ${sem.validations}, callbacks: ${sem.callbacks}` : ''}">✎ ${esc(shortModel(model))}.${esc(persist)}${attrs.length ? `<span class="n">(${esc(attrs.slice(0, 3).join(','))})</span>` : ''}${lc ? `<span class="n" style="color:var(--k-emit)">+${lc} cb</span>` : ''}${skipped ? `<span class="n" style="color:var(--rem)">skips ${skipped} cb</span>` : ''}<span class="dot"></span></span>`;
    }
  }
  if (p.reads.length) {
    const models = [...new Set(p.reads.map((o) => shortModel(o.model || o.label)))];
    R += `<span class="port read" data-act="reads" ${portsAttr(p.reads)} title="${esc(p.reads.map((o) => o.label).join('\n'))}">reads ${esc(models.slice(0, 3).join(', '))}${models.length > 3 ? ` +${models.length - 3}` : ''}<span class="dot"></span></span>`;
  }
  for (const o of p.spawns) R += `<span class="port spawn ${portDiffClass(m, 'spawn', o.target || o.label)}" data-act="spawn" data-arg="${esc(o.target || '')}" ${portsAttr([o])} title="${esc(o.label)} — async, payload: ${esc((o.payload || []).join(', '))}">⇢ ${esc(o.target ? shortId(o.target) : o.label)}<span class="n">async</span><span class="dot"></span></span>`;
  for (const o of p.emits) R += `<span class="port emit" ${portsAttr([o])} title="${esc(o.label)}">◉ ${esc(o.event || o.label)}<span class="dot"></span></span>`;
  for (const [exc, ops] of groupBy(p.throws, (o) => o.exc)) R += `<span class="port throw ${portDiffClass(m, 'throw', exc)}" data-act="throw" data-arg="${ops[0].i}" ${portsAttr(ops)} title="raises ${esc(exc)}">! ${esc(exc)}<span class="dot"></span></span>`;
  for (const o of p.external) R += `<span class="port ext" data-act="external" data-arg="${esc(o.external)}" ${portsAttr([o])} title="${esc(o.label)}">⇄ ${esc(o.label)}<span class="dot"></span></span>`;
  // calls into this class's own helpers are implementation, summarized above the fold
  const helperCalls = p.calls.filter((o) => o.target && ownerOf(o.target) === d.owner && o.target !== m.id);
  const calls = [...groupBy(p.calls.filter((o) => o.target && o.target !== m.id && ownerOf(o.target) !== d.owner), (o) => o.target)];
  if (helperCalls.length) R += `<span class="port call" data-act="helpers" title="${esc([...new Set(helperCalls.map((o) => o.target))].join('\n'))}">uses ${new Set(helperCalls.map((o) => o.target)).size} own helpers<span class="dot"></span></span>`;
  for (const [t, ops] of calls.slice(0, 5)) R += `<span class="port call ${G.methods.has(t) ? '' : 'hidden-link'} ${portDiffClass(m, 'call', t)}" data-act="reveal" data-arg="${esc(t)}" ${portsAttr(ops)} title="calls ${esc(t)}">→ ${esc(shortId(t))}<span class="dot"></span></span>`;
  if (calls.length > 5) R += `<span class="port call" data-act="morecalls" title="More resolved calls">+${calls.length - 5} more calls</span>`;
  // effects reached through private helpers (cached semantic summary), shown on the public contract
  const sm = d.summary;
  if (sm && (sm.writes.length || sm.spawns.length || sm.calls.length || sm.external.length || sm.throws.length)) {
    const via = (x) => `<span class="n" title="via ${esc(x.via)}">via ${esc(shortName(x.via))}</span>`;
    const sp = (x) => `data-ports="sum:${esc(x.target || x.label)}"`;
    for (const [k, xs] of groupBy(sm.writes, (x) => `${x.model || x.label}|${x.persist || ''}`)) R += `<span class="port write" title="${esc(xs.map((x) => `${x.label} via ${x.via}`).join('\n'))}">✎ ${esc(shortModel(xs[0].model || xs[0].label))}.${esc(xs[0].persist || 'write')}${via(xs[0])}<span class="dot"></span></span>`;
    for (const x of sm.spawns) R += `<span class="port spawn" data-act="spawn" data-arg="${esc(x.target || '')}" ${sp(x)} title="${esc(x.label)} via ${esc(x.via)}">⇢ ${esc(x.target ? shortId(x.target) : x.label)}${via(x)}<span class="dot"></span></span>`;
    for (const [t, xs] of [...groupBy(sm.calls, (x) => x.target)].slice(0, 6)) R += `<span class="port call ${G.methods.has(t) ? '' : 'hidden-link'}" data-act="reveal" data-arg="${esc(t)}" ${sp(xs[0])} title="calls ${esc(t)} via ${esc(xs.map((x) => x.via).join(', '))}">→ ${esc(shortId(t))}${via(xs[0])}<span class="dot"></span></span>`;
    if (new Set(sm.calls.map((x) => x.target)).size > 6) R += `<span class="port call" data-act="morecalls">+${new Set(sm.calls.map((x) => x.target)).size - 6} more via helpers</span>`;
    for (const x of sm.external) R += `<span class="port ext" data-act="external" data-arg="${esc(x.external)}" title="${esc(x.label)} via ${esc(x.via)}">⇄ ${esc(x.label)}${via(x)}<span class="dot"></span></span>`;
    for (const [exc, xs] of groupBy(sm.throws, (x) => x.exc)) R += `<span class="port throw" title="raises ${esc(exc)} via ${esc(xs[0].via)}">! ${esc(exc)}${via(xs[0])}<span class="dot"></span></span>`;
  }
  if (p.unknown) R += `<span class="port unknown" data-act="unknown" title="Operations whose target could not be resolved. Shown, not assumed irrelevant.">? ${p.unknown} unresolved</span>`;
  return `<div class="ports"><div class="col in">${L}</div><div class="col out">${R}</div></div>`;
}
const shortModel = (s) => (s || '').split('::').pop();
const shortId = (id) => { const o = ownerOf(id).split('::').pop(); return `${o}${shortName(id)}`; };

// interleave removed base ops into head ops for the diff view
function diffOps(m) {
  const head = pm(m.id, S.pr.head), base = pm(m.id, S.pr.base);
  const dd = S.pr.methods[m.id];
  if (!head || !base || !dd || dd.status !== 'changed') return (head || base).ops.map((o) => ({ o, st: '' }));
  const added = new Set(dd.added), removed = new Set(dd.removed);
  const opMap = dd.opMap; // head -> base
  const out = [];
  let bi = 0;
  for (const o of head.ops) {
    const mapped = opMap[o.i];
    if (mapped != null) { while (bi < mapped) { if (removed.has(bi)) out.push({ o: base.ops[bi], st: 'rem' }); bi++; } bi = mapped + 1; }
    const chg = dd.changes.some((c) => c.op === o.i || (c.ops || []).includes(o.i));
    out.push({ o, st: added.has(o.i) ? 'add' : chg ? 'chg' : '' });
  }
  while (bi < base.ops.length) { if (removed.has(bi)) out.push({ o: base.ops[bi], st: 'rem' }); bi++; }
  return out;
}

function flowHTML(m, d, expr) {
  const rows = S.pr && S.view === 'diff' && pm(m.id, S.pr.head) && pm(m.id, S.pr.base) ? diffOps(m) : d.ops.map((o) => ({ o, st: '' }));
  const vh = S.valueHL && S.valueHL.method === m.id ? S.valueHL : null;
  let h = '<div class="ops">';
  for (const { o, st } of rows) {
    // control-flow LOD compresses expression-level detail (attribute reads, association
    // traversal, opaque library calls); the expressions LOD shows every op.
    if (!expr && !st && (o.attr_read || (o.k === 'READ' && o.assoc && !o.defs?.length) || (o.opaque && !o.defs?.length)) && !(vh && vh.ops.has(o.i))) continue;
    const depth = (o.guard || []).length;
    const txn = (o.ctx || []).some((c) => c.startsWith('transaction'));
    const link = o.target || o.table || o.k === 'SPAWN' || (o.k === 'WRITE' && d.lifecycle?.[o.i]?.length) || o.external || o.defs?.length;
    let lbl = esc(expr && o.expr ? o.expr : o.label || '');
    if (o.k === 'WRITE' && st !== 'rem') {
      const lc = d.lifecycle?.[o.i];
      if (lc?.length) lbl += ` <span class="lc" title="framework lifecycle">⟲ ${esc(lc.map((c) => `${c.event} ${c.method}`).join(', '))}</span>`;
      const sk = d.skipped?.[o.i];
      if (sk?.length) lbl += ` <span class="lc" style="color:var(--rem)" title="this operation bypasses callbacks and validations">⊘ skips ${esc(sk.map((c) => c.method).join(', '))}</span>`;
      if (o.sem && !o.sem.validations && o.sem.callbacks === false) lbl += ' <span class="gd">no validations</span>';
    }
    if (o.k === 'SPAWN') lbl += ` <span class="gd">payload(${esc((o.payload || []).join(', '))})</span>`;
    if (o.k === 'INPUT' && o.type) lbl += ` <span class="gd">: ${esc(o.type)}${o.type_conf === 'name' ? ' (by name)' : ''}</span>`;
    if (o.conf === 'name' || o.conf === 'convention') lbl += ` <span class="gd" title="resolved by ${o.conf} convention">~</span>`;
    const g = (o.guard || []).at(-1);
    const gl = g && g[1] !== 'then' && g[1] !== 'loop' && g[1] !== 'block' ? `<span class="gd">${esc(g[1])}</span> ` : '';
    const cls = [`op k-${o.k}`, o.unknown ? 'unk' : '', o.opaque ? 'opq' : '', txn ? 'txn' : '', o.k === 'SPAWN' ? 'async' : '', link ? 'link' : '', st ? `d-${st}` : '', vh && vh.ops.has(o.i) && st !== 'rem' ? (vh.src === o.i ? 'vhl-src' : 'vhl') : ''].join(' ');
    h += `<div class="${cls}" ${st === 'rem' ? '' : `data-ports="op:${o.i}" data-op="${o.i}"`} data-act="op" style="padding-left:${0.6 + depth * 1.1}em" title="${esc(o.expr || o.label || '')}${o.loc ? `\nline ${o.loc[0]}` : ''}"><span class="k">${o.k}</span><span class="lbl">${gl}${lbl}</span><span class="ln">${o.loc ? o.loc[0] : ''}</span></div>`;
  }
  return h + '</div>';
}

async function fillSource(el, m, d) {
  const body = $('.body', el);
  const headD = S.pr ? pm(m.id, S.pr.head) : d, baseD = S.pr ? pm(m.id, S.pr.base) : null;
  const showRev = S.pr ? (S.view === 'before' ? S.pr.base : S.pr.head) : S.head;
  const dd = S.view === 'before' ? (baseD || headD) : (headD || baseD);
  const lines = await getSource(dd.file, S.pr && !(S.view === 'before' ? baseD : headD) ? (S.view === 'before' ? S.pr.head : S.pr.base) : showRev);
  if (!lines || !el.isConnected) return;
  const take = (D, L) => L.slice(D.loc[0] - 1, D.loc[2]).map((t, i) => ({ t, n: D.loc[0] + i }));
  let rows = take(dd, lines).map((r) => ({ ...r, st: '' }));
  if (S.pr && S.view === 'diff' && headD && baseD && diffStatus(m.id) === 'changed') {
    const bl = await getSource(baseD.file, S.pr.base);
    rows = lineDiff(take(baseD, bl), take(headD, lines));
  }
  // IR markers per line
  const marks = new Map();
  for (const o of dd.ops) if (o.loc && o.k !== 'INPUT') { if (!marks.has(o.loc[0])) marks.set(o.loc[0], []); marks.get(o.loc[0]).push(o); }
  const vh = S.valueHL && S.valueHL.method === m.id ? S.valueHL : null;
  const hlLines = new Set(vh ? [...vh.ops].map((i) => dd.ops[i]?.loc?.[0]) : []);
  body.innerHTML = `<div class="src">${rows.map((r) => {
    const mk = r.st === 'rem' ? null : marks.get(r.n);
    const ports = mk ? `data-ports="${mk.map((o) => `op:${o.i}`).join(' ')}"` : '';
    const sym = r.st === 'add' ? '+' : r.st === 'rem' ? '−' : mk ? `<span class="mk" data-act="op" data-op="${mk.find((o) => o.target || o.k === 'SPAWN' || o.k === 'WRITE')?.i ?? mk[0].i}" title="${esc(mk.map((o) => `${o.k} ${o.label}`).join('\n'))}" style="color:var(--k-${mk[0].k.toLowerCase()})">●</span>` : '';
    return `<div class="l ${r.st} ${hlLines.has(r.n) && r.st !== 'rem' ? 'hl' : ''}" ${ports}><span class="g">${r.st === 'rem' ? '' : r.n}</span><span class="m">${sym}</span><span>${highlightLine(r.t, langOf(dd.file))}</span></div>`;
  }).join('')}</div>`;
  scheduleEdges();
}

function lineDiff(a, b) {
  const n = a.length, mm = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(mm + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = mm - 1; j >= 0; j--) dp[i][j] = a[i].t.trim() === b[j].t.trim() ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n || j < mm) {
    if (i < n && j < mm && a[i].t.trim() === b[j].t.trim()) { out.push({ ...b[j], st: '' }); i++; j++; }
    else if (j < mm && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.push({ ...b[j], st: 'add' }); j++; }
    else { out.push({ ...a[i], st: 'rem' }); i++; }
  }
  return out;
}

// -------------------------------------------------------------- edge drawing
let edgeTimer = null;
function scheduleEdges() { if (edgeTimer) return; edgeTimer = requestAnimationFrame(() => { edgeTimer = null; drawEdges(); }); }

function anchor(nodeId, port, side) {
  const n = G.methods.get(nodeId) || G.boxes.get(nodeId);
  if (!n || n.x == null) return null;
  // collapsed class: member-specific stubs on the class boundary (never merge ports)
  if (G.methods.has(nodeId)) {
    const b = G.boxes.get(n.cls);
    if (b && boxCollapsed(b)) {
      const i = b.members.indexOf(nodeId);
      return { x: side === 'out' ? b.x + b.w : b.x, y: b.y + (b.h * (i + 1)) / (b.members.length + 1), collapsed: b.id };
    }
  }
  const el = nodesEl.querySelector(`[data-node="${CSS.escape(nodeId)}"]`);
  const fallback = { x: side === 'out' ? n.x + n.w : n.x, y: n.y + Math.min(18, n.h / 2) };
  if (!el || !port || port === 'in' || port === 'out') return fallback;
  let pel = null;
  if (port === 'ret') pel = el.querySelector('[data-ports2="ret"]');
  else for (const tok of port.split(' ')) { pel = el.querySelector(`[data-ports~="${CSS.escape(tok)}"]`); if (pel) break; }
  if (!pel) return fallback;
  const er = el.getBoundingClientRect(), pr = pel.getBoundingClientRect();
  const z = S.cam.z;
  let y = n.y + (pr.top + pr.height / 2 - er.top) / z;
  y = Math.max(n.y + 6, Math.min(n.y + n.h - 6, y));
  let x = side === 'out' ? n.x + n.w : n.x;
  // ports in the right column of a contract anchor on the right edge, left column on the left
  return { x, y };
}

function drawEdges() {
  const allow = PROJ.execution;
  const focusSet = S.focus ? new Set([S.focus, ...(G.boxes.get(S.focus)?.members || [])]) : null;
  // execution arrows always; data, state and error arrows only for the focused card
  const near = (e) => focusSet && (focusSet.has(e.from) || focusSet.has(e.to));
  const vis = EDGES.filter((e) => e.trace || allow.has(e.kind) || (near(e) && PROJ.all.has(e.kind)));
  // bundle edges whose endpoints are both inside collapsed classes
  const drawn = [];
  const bundles = new Map();
  for (const e of vis) {
    const a = anchor(e.from, e.fp, 'out'), b = anchor(e.to, e.tp, 'in');
    if (!a || !b) continue;
    if (a.collapsed && b.collapsed) {
      const k = `${a.collapsed}|${b.collapsed}|${e.kind}|${e.st}`;
      if (!bundles.has(k)) bundles.set(k, { e, a, b, n: 0, labels: new Set() });
      const bb = bundles.get(k); bb.n++; if (e.label) bb.labels.add(e.label);
      // keep per-member stubs: bundle shares the middle of the path only
      drawn.push({ e, a, b, bundle: k });
    } else drawn.push({ e, a, b });
  }
  let svg = '';
  const labels = [];
  for (const { e, a, b, bundle } of drawn) {
    const self = e.from === e.to;
    const fromBox = G.methods.get(e.from)?.cls, toBox = G.methods.get(e.to)?.cls;
    const sameBox = fromBox && fromBox === toBox && !a.collapsed;
    let d;
    if (self) { d = `M${a.x},${a.y} c 40,0 40,30 0,30`; }
    else if (sameBox) {
      // call between members of one class: a tight arc along the class's right edge
      const t = G.methods.get(e.to), bx = t.x + t.w;
      const by = b.y, bulge = 26 + Math.min(60, Math.abs(by - a.y) / 6);
      d = `M${a.x},${a.y} C${a.x + bulge},${a.y} ${bx + bulge},${by} ${bx + 2},${by}`;
    }
    else if (isVertical()) {
      // top-down: leave the bottom of the caller, enter the top of the callee
      const ra = (a.collapsed && G.boxes.get(a.collapsed)) || nodeRect(e.from), rb = (b.collapsed && G.boxes.get(b.collapsed)) || nodeRect(e.to);
      const ax = ra.x + ra.w / 2, ay = ra.y + ra.h, bx = rb.x + rb.w / 2, by = rb.y;
      if (by > ay + 20) { const dy = Math.max(30, (by - ay) / 2); d = `M${ax},${ay} C${ax},${ay + dy} ${bx},${by - dy} ${bx},${by - 2}`; }
      else { // same row or upward: go around the side
        const sx = bx > ax ? ra.x + ra.w : ra.x, tx = bx > ax ? rb.x : rb.x + rb.w, ty = rb.y + Math.min(rb.h / 2, 24), sy = ra.y + Math.min(ra.h / 2, 24);
        const dx = Math.max(40, Math.abs(tx - sx) / 2) * (bx > ax ? 1 : -1);
        d = `M${sx},${sy} C${sx + dx},${sy} ${tx - dx},${ty} ${tx},${ty}`;
      }
      a.x = ax; a.y = ay; b.x = bx; b.y = by;
    }
    else if (b.x > a.x + 20) {
      const bb = bundle && bundles.get(bundle);
      if (bb) { // converge to the bundle midpoint so parallel class-level flows read as one
        const mx = (bb.a.x + bb.b.x) / 2, my = (bb.a.y + bb.b.y) / 2;
        d = `M${a.x},${a.y} C${a.x + 60},${a.y} ${mx - 60},${my} ${mx},${my} S${b.x - 60},${b.y} ${b.x},${b.y}`;
      } else {
        const dx = Math.max(40, (b.x - a.x) / 2);
        d = `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
      }
    } else {
      // backwards edge: leave right, loop around, enter left
      const out = 50, ex = b.x - out;
      const midY = Math.abs(a.y - b.y) < 40 ? Math.max(a.y, b.y) + 70 : (a.y + b.y) / 2;
      d = `M${a.x},${a.y} C${a.x + out * 2},${a.y} ${a.x + out * 2},${midY} ${(a.x + ex) / 2},${midY} S${ex - out},${b.y} ${b.x},${b.y}`;
    }
    const hl = focusSet && (focusSet.has(e.from) || focusSet.has(e.to));
    const dim = focusSet && !hl && G.methods.size > 6;
    const cls = `e ${e.kind} ${e.trace ? 'trace' : ''} ${e.st && e.st !== 'same' ? 'st-' + e.st : ''} ${bundle ? 'bundle' : ''} ${hl ? 'hl' : ''} ${dim ? 'dim' : ''}`;
    svg += `<path class="${cls}" d="${d}" marker-end="url(#arr)"><title>${esc(`${e.kind}: ${e.from} → ${e.to}${e.label ? ` (${e.label})` : ''}`)}</title></path>`;
    if (e.label && (lodZ() > 0.62 || (hl && drawn.length < 5)) && (e.kind === 'async' || e.kind === 'lifecycle' || e.kind === 'error' || (e.kind === 'write' && lodZ() > 0.5) || (e.kind === 'data' && lodZ() > 0.6) || e.trace) && !bundle) {
      labels.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - 6, t: e.label, k: e.kind });
    }
  }
  for (const [, bb] of bundles) if (bb.n > 1) labels.push({ x: (bb.a.x + bb.b.x) / 2, y: (bb.a.y + bb.b.y) / 2 - 8, t: `${bb.n} ${bb.e.kind}`, k: bb.e.kind });
  const fsz = 11 / S.cam.z;
  // greedy label placement: drop labels that would overlap an already placed one
  const placed = [];
  labels.sort((a, b) => (a.k === 'async' ? 0 : 1) - (b.k === 'async' ? 0 : 1));
  for (const l of labels) {
    const w = Math.min(48, l.t.length) * fsz * 0.55, h = fsz * 1.2;
    const box = { x0: l.x - w / 2, x1: l.x + w / 2, y0: l.y - h, y1: l.y };
    if (placed.some((p) => p.x0 < box.x1 && box.x0 < p.x1 && p.y0 < box.y1 && box.y0 < p.y1)) { l.skip = true; continue; }
    placed.push(box);
  }
  for (const l of labels.filter((x) => !x.skip)) svg += `<text class="elabel ${l.k}" x="${l.x}" y="${l.y}" text-anchor="middle" style="font-size:${fsz}px">${esc(l.t.length > 48 ? l.t.slice(0, 47) + '…' : l.t)}</text>`;
  edgeG.innerHTML = svg;
  // size the SVG to the content: a huge fixed layer gets dropped by some browsers
  // (Safari) once the canvas is scaled up, which hides every edge
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of [...G.boxes.values(), ...G.methods.values()]) if (n.x != null) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h); }
  if (!isFinite(x0)) { x0 = y0 = 0; x1 = y1 = 1; }
  const M = 400;
  const svgEl = edgeG.ownerSVGElement;
  Object.assign(svgEl.style, { left: `${x0 - M}px`, top: `${y0 - M}px`, width: `${x1 - x0 + 2 * M}px`, height: `${y1 - y0 + 2 * M}px` });
  edgeG.setAttribute('transform', `translate(${M - x0},${M - y0})`);
}

// ------------------------------------------------------------ exploded view
// Experimental: tilt the canvas like a CAD exploded assembly. Application code
// stays on the top plate; the framework behavior that the IR dialects model
// (persistence lifecycle, generated association readers, job enqueueing) is drawn
// on a plate *behind* it, pinned under the exact op that triggers it.
const UNDER = 320;
function explodeTilt() {
  const c = S.explodeCenter || { x: 0, y: 0 };
  return ` translate(${c.x}px, ${c.y}px) rotateX(40deg) rotateZ(-6deg) translate(${-c.x}px, ${-c.y}px)`;
}
function renderExplode() {
  let under = $('#under');
  if (!S.explode) { under?.remove(); world.classList.remove('exploded'); return; }
  world.classList.add('exploded');
  if (!under) { under = document.createElement('div'); under.id = 'under'; world.insertBefore(under, world.firstChild); }
  let html = '';
  for (const m of G.methods.values()) {
    const d = mData(m.id);
    if (!d || m.x == null) continue;
    const el = nodesEl.querySelector(`[data-node="${CSS.escape(m.id)}"]`);
    let k = 0;
    for (const o of d.ops) {
      let plate = null;
      if (o.k === 'WRITE' && o.sem) {
        const cbs = d.lifecycle?.[o.i] || [], skipped = d.skipped?.[o.i] || [];
        const stages = o.sem.callbacks
          ? [...(o.sem.validations ? ['validate'] : []), 'before_*', `SQL ${/destroy|delete/.test(o.persist) ? 'DELETE' : /create/.test(o.persist) ? 'INSERT' : 'UPDATE'} ${o.table || ''}`, 'after_*', ...(o.sem.transaction ? ['COMMIT'] : []), 'after_commit']
          : [`SQL ${/delete/.test(o.persist) ? 'DELETE' : /insert|upsert/.test(o.persist) ? 'INSERT' : 'UPDATE'} ${o.table || ''} (bulk, no callbacks, no validations)`];
        plate = `<div class="pt">ActiveRecord · ${esc(o.persist)}</div>${stages.map((st) => {
          const hits = cbs.filter((c) => (st === 'validate' && /validat/.test(c.event)) || (st === 'before_*' && c.event.startsWith('before')) || (st === 'after_*' && /^after_(save|create|update|destroy|touch)$/.test(c.event)) || (st === 'after_commit' && /commit/.test(c.event)));
          return `<div class="st">${esc(st)}${hits.map((c) => `<span class="cb">⟲ ${esc(c.method)}${c.declared_in && !c.target?.startsWith(d.owner) ? ` <i>(${esc(c.declared_in)})</i>` : ''}</span>`).join('')}</div>`;
        }).join('')}${skipped.length ? `<div class="st sk">bypassed: ${esc(skipped.map((c) => c.method).join(', '))}</div>` : ''}`;
      } else if (o.k === 'READ' && o.assoc) {
        plate = `<div class="pt">generated reader · ${esc(o.assoc_kind)} :${esc(o.assoc)}</div><div class="st">lazy ${esc(o.assoc_kind === 'belongs_to' ? 'SELECT … WHERE id = fk' : 'SELECT … WHERE fk = id')} on ${esc(o.table || '?')}</div><div class="st">cached on the record after first load</div>`;
      } else if (o.k === 'SPAWN') {
        plate = `<div class="pt">${o.async === 'deliver_later' ? 'ActionMailer' : 'ActiveJob / Sidekiq'} · ${esc(o.async)}</div><div class="st">serialize payload (${esc((o.payload || []).join(', '))})</div><div class="st">enqueue → queue adapter</div><div class="st">worker process → ${esc(o.target ? shortId(o.target) : '?')}</div>`;
      } else if (o.k === 'REGION' && o.region === 'transaction') {
        plate = `<div class="pt">transaction</div><div class="st">BEGIN</div><div class="st">… ops inside run on one connection …</div><div class="st">COMMIT → after_commit callbacks fire</div>`;
      }
      if (!plate) continue;
      let y = m.y + 20;
      const pe = el?.querySelector(`[data-ports~="op:${o.i}"]`);
      if (pe && el) y = Math.max(m.y, Math.min(m.y + m.h, m.y + (pe.getBoundingClientRect().top - el.getBoundingClientRect().top) / S.cam.z));
      const x = m.x + m.w - 150 + (k++) * 290;
      html += `<div class="plate" style="left:${x}px;top:${y}px">${plate}</div><div class="pin" style="left:${x + 10}px;top:${y + 4}px"></div>`;
    }
  }
  under.innerHTML = html;
}

// ------------------------------------------------------------ camera input
let lastLOD = '';
function onCamera() {
  applyCamera();
  updateCrumbs();
  renderMapLabels();
  scaleLaneLabels();
  // re-render only cards whose LOD or collapse state changed
  if (S.detail === 'auto' || S.scope === 'focus') scheduleFidelity();
  const sig = [...G.methods.values()].map((m) => (fontOf(m) * S.cam.z < 5.5 ? 'b' : m.fid)).join() + [...G.boxes.values()].map(boxCollapsed).join() + [...G.boxes.values()].filter((b) => b.kind === 'concept').map((b) => (fontOf(b) * S.cam.z < 5.5 ? 'b' : b.fid)).join();
  if (sig !== lastLOD) { lastLOD = sig; renderAll(); scheduleEdges(); }
  writeHashSoon();
}
// Level changes during a gesture are applied after a short pause, keeping the point
// under the pointer (or the screen centre) fixed, so the card grows around your gaze.
let fidT = null;
function scheduleFidelity() {
  clearTimeout(fidT);
  fidT = setTimeout(() => {
    const before = new Map([...G.methods.values()].map((m) => [m.id, m.fid]));
    for (const m of G.methods.values()) before.set(m.id, levelFor(m));
    if ([...G.methods.values()].every((m) => before.get(m.id) === m.fid)) return;
    relayoutAt(lastPointer);
  }, 140);
}
async function relayoutAt(pt) {
  const r = stage.getBoundingClientRect();
  const px = pt && pt.x ? pt : { x: r.width / 2, y: r.height / 2 };
  const el = document.elementFromPoint(px.x + r.left, px.y + r.top)?.closest('[data-node]');
  const id = el?.dataset.node;
  const rect = id && nodeRect(id);
  const wx = (px.x - S.cam.x) / S.cam.z, wy = (px.y - S.cam.y) / S.cam.z;
  const frac = rect ? { fx: (wx - rect.x) / rect.w, fy: (wy - rect.y) / rect.h } : null;
  await relayout({ anchor: null });
  const after = id && nodeRect(id);
  if (after && frac) {
    S.cam.x = px.x - (after.x + Math.max(0, Math.min(1, frac.fx)) * after.w) * S.cam.z;
    S.cam.y = px.y - (after.y + Math.max(0, Math.min(1, frac.fy)) * after.h) * S.cam.z;
    applyCamera();
  }
}

// Map-style labels: when a class or method is too small to carry readable text,
// its name is drawn in screen space at a constant size, with collision avoidance
// (focus and PR-significant items win), like place names on a map.
function renderMapLabels() {
  const L = $('#labels');
  const z = S.cam.z;
  const items = [];
  const vw = stage.clientWidth, vh = stage.clientHeight;
  const toS = (x, y) => [x * z + S.cam.x, y * z + S.cam.y];
  for (const b of G.boxes.values()) {
    if (b.x == null || b.kind !== 'class' || !boxCollapsed(b)) continue;
    const [sx, sy] = toS(b.x + b.w / 2, b.y + b.h / 2);
    const st = S.pr ? (S.pr.entities[b.id] === 'added' ? 'st-added' : S.pr.classChanges[b.id] || b.members.some((m) => diffStatus(m)) ? 'st-changed' : '') : '';
    const pri = (S.focus === b.id || b.members.includes(S.focus)) ? 0 : st ? 1 : 2;
    items.push({ id: b.id, sx, sy, t: b.id.split('::').pop(), k: 'c', pri, st, bw: b.w * z, bh: b.h * z });
  }
  for (const m of G.methods.values()) {
    const b = G.boxes.get(m.cls);
    if (m.x == null || !b || boxCollapsed(b)) continue;
    if (fontOf(m) * S.cam.z >= 5.5) continue;
    const [sx, sy] = toS(m.x + m.w / 2, m.y + m.h / 2);
    const st = diffStatus(m.id);
    items.push({ id: m.id, sx, sy, t: shortName(m.id), k: 'm', pri: S.focus === m.id ? 0 : st ? 1 : 3, st: st ? `st-${st}` : '', bw: m.w * z, bh: m.h * z });
  }
  items.sort((a, b) => a.pri - b.pri);
  const placed = [], shown = new Set();
  let html = '';
  for (const it of items) {
    if (it.sx < -50 || it.sy < -20 || it.sx > vw + 50 || it.sy > vh + 20) continue;
    // a label stays inside its box: shrink to fit, and drop it when the box is too small
    const natural = it.t.length * (it.k === 'c' ? 6.6 : 6.4);
    const fs = Math.min(it.k === 'c' ? 11 : 10.5, ((it.bw - 10) / natural) * 11, it.bh * 0.6);
    if (fs < 7 && it.pri > 0) continue;
    it.fs = Math.max(fs, 7);
    const w = Math.min(natural * it.fs / 11 + 8, it.bw), h = it.fs + 6;
    const r = { x0: it.sx - w / 2 - 3, x1: it.sx + w / 2 + 3, y0: it.sy - h / 2 - 2, y1: it.sy + h / 2 + 2 };
    if (placed.some((p) => p.x0 < r.x1 && r.x0 < p.x1 && p.y0 < r.y1 && r.y0 < p.y1)) continue;
    placed.push(r); shown.add(it.id);
    html += `<div class="ml ${it.k === 'm' ? 'm' : ''} ${S.focus === it.id ? 'sel' : ''} ${it.st}" style="left:${it.sx}px;top:${it.sy}px;font-size:${it.fs}px;max-width:${Math.max(40, it.bw - 4)}px">${esc(it.t)}</div>`;
  }
  L.innerHTML = html;
  for (const b of G.boxes.values()) nodesEl.querySelector(`[data-node="${CSS.escape(b.id)}"]`)?.classList.toggle('labelled', shown.has(b.id));
}

// IDE-style breadcrumbs for whatever is at the center of the view, as deep as the
// zoom level makes meaningful: folders far out, then file, class, method up close.
function updateCrumbs() {
  // A level is added only once you are "inside" it: its region covers most of the
  // screen. Zooming a little does not change the breadcrumb.
  const el = $('#crumbs');
  if (!G.boxes.size) { el.style.display = 'none'; return; }
  const z = S.cam.z, vw = stage.clientWidth - ($('#panel').hidden ? 0 : 380), vh = stage.clientHeight;
  const V = { x0: -S.cam.x / z, y0: -S.cam.y / z, x1: (vw - S.cam.x) / z, y1: (vh - S.cam.y) / z };
  const va = (V.x1 - V.x0) * (V.y1 - V.y0);
  const cov = (r) => Math.max(0, Math.min(V.x1, r.x + r.w) - Math.max(V.x0, r.x)) * Math.max(0, Math.min(V.y1, r.y + r.h) - Math.max(V.y0, r.y)) / va;
  const IN = 0.6;
  const parts = [S.repo];
  const lanes = (S.laneRects || []).filter((r) => r.lane !== 'db' && r.lane !== 'external');
  if (S.lens === 'folders') {
    const pre = new Map(); // every folder prefix -> union of its lanes
    for (const r of lanes) {
      const ps = r.lane.split('/');
      for (let i = 1; i <= ps.length; i++) {
        const k = ps.slice(0, i).join('/'); const u = pre.get(k);
        pre.set(k, u ? { x: Math.min(u.x, r.x), y: Math.min(u.y, r.y), w: Math.max(u.x + u.w, r.x + r.w) - Math.min(u.x, r.x), h: Math.max(u.y + u.h, r.y + r.h) - Math.min(u.y, r.y) } : { x: r.x, y: r.y, w: r.w, h: r.h });
      }
    }
    let deep = '';
    for (const [k, r] of pre) if (cov(r) >= IN && k.length > deep.length) deep = k;
    if (deep) parts.push(...deep.split('/'));
  } else {
    const l = lanes.find((r) => cov(r) >= IN);
    if (l) parts.push(laneName(l.lane));
  }
  const crumbs = parts.map((p) => `<span>${esc(p)}</span>`);
  let tail = '';
  const cls = [...G.boxes.values()].find((b) => b.kind === 'class' && b.x != null && cov(b) >= IN * 0.8);
  if (cls) {
    tail += ` › <b>${esc(cls.id)}</b>`;
    const m = cls.members.map((id) => G.methods.get(id)).find((m) => m && cov(m) >= IN * 0.8);
    if (m) tail += ` › <b>${esc(shortName(m.id))}</b>`;
  }
  el.innerHTML = crumbs.join(' / ') + tail;
  el.style.display = 'block';
}

function zoomAt(sx, sy, factor) {
  const z0 = S.cam.z, z1 = Math.max(0.04, Math.min(6, z0 * factor));
  lastPointer = { x: sx, y: sy }; // fidelity changes keep this point fixed
  S.cam.x = sx - ((sx - S.cam.x) * z1) / z0;
  S.cam.y = sy - ((sy - S.cam.y) * z1) / z0;
  S.cam.z = z1;
  onCamera();
}

let zoomIdle = null, lastPointer = { x: 0, y: 0 }, altAcc = 0;
stage.addEventListener('wheel', (ev) => {
  if (ev.target.closest?.('#panes')) return; // panes scroll natively
  const r = stage.getBoundingClientRect();
  const sx = ev.clientX - r.left, sy = ev.clientY - r.top;
  lastPointer = { x: sx, y: sy };
  // independent source scrolling: plain wheel over a scrollable card body scrolls it
  const body = ev.target.closest?.('.card .body');
  if (body && !ev.ctrlKey && !ev.metaKey && body.scrollHeight > body.clientHeight + 2) {
    const atTop = body.scrollTop <= 0 && ev.deltaY < 0, atBot = body.scrollTop + body.clientHeight >= body.scrollHeight - 1 && ev.deltaY > 0;
    if (!atTop && !atBot) return;
  }
  ev.preventDefault();
  if (ev.altKey) { // detail without moving the camera
    altAcc += ev.deltaY;
    if (Math.abs(altAcc) > 60) { const step = altAcc < 0 ? 1 : -1; altAcc = 0; lastPointer = { x: sx, y: sy }; setDetail('manual', Math.max(0, Math.min(5, (S.detail === 'manual' ? S.fid : (G.methods.get(S.focus)?.fid ?? 2)) + step))); }
    return;
  }
  if (ev.ctrlKey || ev.metaKey || !ev.deltaX && Math.abs(ev.deltaY) >= 50 && ev.deltaMode === 0 && !ev.shiftKey && Number.isInteger(ev.deltaY)) {
    // pinch (ctrlKey) or mouse wheel → zoom
    const f = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.012 : 0.0022));
    zoomAt(sx, sy, f);
    clearTimeout(zoomIdle);

  } else {
    S.cam.x -= ev.deltaX; S.cam.y -= ev.deltaY; onCamera();
  }
}, { passive: false });

// Zooming into a card makes it the focus: foveation follows the user's attention.
let zoomedIn = false;
function autoFocusUnderPointer() {
  const el = document.elementFromPoint(lastPointer.x + stage.getBoundingClientRect().left, lastPointer.y + stage.getBoundingClientRect().top)?.closest('.card[data-node]');
  if (!el) return;
  const id = el.dataset.node;
  const m = G.methods.get(id);
  if (!m) return;
  const sw = m.w * S.cam.z, vw = stage.clientWidth;
  return; // focus is explicit now (click); zoom never changes it
}

let drag = null;
stage.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0 || ev.target.closest('#panel, #panes, .popover, button, input')) return;
  if (ev.target.closest('[data-act]') && !ev.target.closest('.cls .ch, .card .hd')) return;
  drag = { x: ev.clientX, y: ev.clientY, cx: S.cam.x, cy: S.cam.y, moved: false, id: ev.pointerId };
});
window.addEventListener('pointermove', (ev) => {
  if (!drag) return;
  const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true; stage.classList.add('panning');
  S.cam.x = drag.cx + dx; S.cam.y = drag.cy + dy; onCamera();
});
window.addEventListener('pointerup', (ev) => {
  if (drag && !drag.moved && !ev.target.closest('[data-node], #panel, #panes, .popover, #bar')) { S.focus = null; S.valueHL = null; S.trace = null; relayout(); }
  if (drag?.moved) stage.dataset.justDragged = '1';
  drag = null; stage.classList.remove('panning');
  setTimeout(() => delete stage.dataset.justDragged, 0);
});

// touch pinch
const touches = new Map();
stage.addEventListener('touchstart', (e) => { for (const t of e.changedTouches) touches.set(t.identifier, t); }, { passive: true });
stage.addEventListener('touchmove', (e) => {
  if (e.touches.length !== 2) return;
  e.preventDefault();
  const [a, b] = e.touches, pa = touches.get(a.identifier), pb = touches.get(b.identifier);
  if (!pa || !pb) return;
  const d0 = Math.hypot(pa.clientX - pb.clientX, pa.clientY - pb.clientY), d1 = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const r = stage.getBoundingClientRect();
  zoomAt((a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top, d1 / d0);
  touches.set(a.identifier, a); touches.set(b.identifier, b);
}, { passive: false });
stage.addEventListener('touchend', (e) => { for (const t of e.changedTouches) touches.delete(t.identifier); });

function fitAll(apply = true, ids = null) {
  const rects = ids ? ids.map(nodeRect).filter(Boolean) : [...G.boxes.values()].filter((b) => b.x != null).map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
  if (!rects.length) return;
  const x0 = Math.min(...rects.map((r) => r.x)) - 60, y0 = Math.min(...rects.map((r) => r.y)) - 60;
  const x1 = Math.max(...rects.map((r) => r.x + r.w)) + 60, y1 = Math.max(...rects.map((r) => r.y + r.h)) + 60;
  const vw = stage.clientWidth - ($('#panel').hidden ? 0 : 380), vh = stage.clientHeight;
  const z = Math.min(2.2, vw / (x1 - x0), vh / (y1 - y0));
  S.cam = { z, x: (vw - (x1 - x0) * z) / 2 - x0 * z, y: (vh - (y1 - y0) * z) / 2 - y0 * z };
  if (apply) { world.classList.add('anim'); onCamera(); setTimeout(() => { world.classList.remove('anim'); scheduleEdges(); }, 360); }
}

// ------------------------------------------------------------ interactions
document.addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-meaning]');
  if (!t) return;
  ev.stopPropagation(); ev.preventDefault();
  openMeaning(t.dataset.meaning);
}, true);
nodesEl.addEventListener('click', async (ev) => {
  if (stage.dataset.justDragged) return;
  const t = ev.target.closest('[data-act]');
  const nodeEl = ev.target.closest('[data-node]');
  if (!nodeEl) return;
  const id = nodeEl.dataset.node;
  const act = t?.dataset.act;
  const arg = t?.dataset.arg;
  ev.stopPropagation();
  closePopover();
  switch (act) {
    case 'focus': case undefined:
      if (S.focus === id && act === 'focus') { fitAll(true, [id]); return; }
      S.focus = id; S.valueHL = null; if (S.trace && !S.trace.methods.includes(id)) S.trace = null; wantAnn([id], true); return relayout({ anchor: id });
    case 'focusbox': S.focus = id; return relayout({ anchor: id });
    case 'meaning': S.focus = id; if (G.boxes.get(id)?.ent) loadExpl(G.boxes.get(id).ent, true); openMeaning(G.boxes.get(id)?.ent || id); return relayout({ anchor: id });
    case 'openAction': { S.focus = arg; await openAction(id, arg); return relayout({ anchor: id }); }
    case 'openLife': {
      const b = G.boxes.get(id);
      const l = b.data?.actions?.lifecycle.find((x) => x.verb === arg);
      for (const c of (l?.callbacks || []).slice(0, 8)) if (c.target) { await revealMethod(c.target, { anchor: id, dir: 1, silent: true }); (b.opened ||= []).some((o) => o.to === c.target) || b.opened.push({ port: `life:${arg}`, to: c.target, label: c.event, async: true }); }
      wantAnn((l?.callbacks || []).map((c) => c.target).filter(Boolean).slice(0, 8), true);
      return relayout({ anchor: id });
    }
    case 'toggleLinks': { const b = G.boxes.get(id); b.showLinks = !linksShown(b); return relayout({ anchor: id }); }
    case 'expandConcept': {
      const cid = `concept:${arg}`;
      if (G.boxes.has(cid)) { S.focus = cid; return relayout({ anchor: cid }); }
      await revealConcept(arg, { anchor: id, dir: 0 });
      return relayout({ anchor: id });
    }
    case 'lodp': case 'lodm': { const m = G.methods.get(id) || G.boxes.get(id); m.fix = Math.max(0, Math.min(5, (m.fix ?? m.fid ?? 2) + (act === 'lodp' ? 1 : -1))); S.rescale = true; return relayout({ anchor: id }); }
    case 'sx': { // open/close one block of the story
      const m = G.methods.get(id); m.sx ||= {};
      const isOpen = t.parentElement.classList.contains('open');
      m.sx[arg] = !isOpen;
      renderCard(m); return scheduleEdges();
    }
    case 'sxminor': { const m = G.methods.get(id); m.sxMinor = !m.sxMinor; renderCard(m); return scheduleEdges(); }
    case 'rgToggle': { const k = `${id}|${arg}`; S.rgOpen.has(k) ? S.rgOpen.delete(k) : S.rgOpen.add(k); measureCache.clear(); return relayoutAt(lastPointer); }
    case 'pin': { const m = G.methods.get(id) || G.boxes.get(id); m.pinned = m.fix == null; m.fix = m.pinned ? m.fid : null; S.rescale = true; syncDetailBar(); return relayout({ anchor: id }); }
    case 'close': removeNode(id); return relayout({ anchor: S.focus });
    case 'hidden': return showHiddenMembers(id, t);
    case 'callers': return revealCallers(id, t);
    case 'reveal': await revealMethod(arg, { anchor: id, dir: 1 }); return;
    case 'spawn': if (arg) { await revealMethod(arg, { anchor: id, dir: 1 }); toast('Async boundary: payload crosses into a separate execution context'); } return;
    case 'consumers': return arg ? traceFrom(id, { field: arg }) : revealConsumers(id, arg, t);
    case 'param': return traceFrom(id, { param: arg });
    case 'write': return revealWrite(id, +arg);
    case 'reads': return revealReads(id, t);
    case 'throw': return revealThrow(id, +arg);
    case 'external': await revealBox('external', `ext:${arg}`, { anchor: id }); return relayout({ anchor: id });
    case 'unknown': return showUnknown(id, t);
    case 'morecalls': return showMoreCalls(id, t);
    case 'helpers': { const d = mData(id); const hs = [...new Set(d.ports.calls.filter((o) => o.target && ownerOf(o.target) === d.owner).map((o) => o.target))]; return popover(t, 'Own helpers (implementation)', hs.map((h) => ({ label: shortName(h), act: () => revealMethod(h, { anchor: id, dir: 0 }) }))); }
    case 'op': return opClick(id, +t.dataset.op, t);
  }
});
nodesEl.addEventListener('dblclick', (ev) => {
  const el = ev.target.closest('.card[data-node]');
  if (!el || ev.target.closest('.body')) return;
  const m = G.methods.get(el.dataset.node);
  if (!m) return;
  if (ev.shiftKey) inspect(m.id); else openPanes([m.id]); // double-click opens the method as panes; shift = inspect on canvas
});
// Inspect: bring one card to comfortable reading size, centred, without changing levels
function inspect(id) {
  const m = G.methods.get(id);
  if (!m) return;
  S.focus = id;
  const vw = stage.clientWidth - ($('#panel').hidden ? 0 : 380), vh = stage.clientHeight;
  const z = Math.min(14 / fontOf(m), (vw * 0.92) / m.w, Math.max(14 / fontOf(m) * 0.75, (vh * 0.9) / m.h));
  S.cam.z = z;
  S.cam.x = vw / 2 - (m.x + m.w / 2) * z;
  S.cam.y = vh / 2 - (m.y + m.h / 2) * z;
  if (m.h * z > vh) S.cam.y = 24 - m.y * z;
  world.classList.add('anim'); applyCamera(); renderAll(); scheduleEdges();
  setTimeout(() => world.classList.remove('anim'), 400);
}

async function opClick(mid, i, el) {
  const d = mData(mid);
  const o = d?.ops[i];
  if (!o) return;
  if (o.target && (o.k === 'CALL' || o.k === 'SPAWN')) return revealMethod(o.target, { anchor: mid, dir: 1 });
  if (o.k === 'WRITE' && (o.table || d.lifecycle?.[i]?.length)) return revealWrite(mid, i);
  if (o.k === 'READ' && o.table) { await revealBox('table', `table:${o.table}`, { anchor: mid }); return relayout({ anchor: mid }); }
  if (o.external || o.opaque) { await revealBox('external', `ext:${o.external || o.opaque}`, { anchor: mid }); return relayout({ anchor: mid }); }
  if (o.k === 'THROW') return revealThrow(mid, i);
  if (o.defs?.length || o.uses?.length) return followValue(mid, null, i);
}

// Follow a value: transitive def→use within the method (data dependencies),
// plus the guards that control its uses (supporting dependencies).
// Cross-method value trace: reveal the methods a value passes through, light up
// the steps that touch it, and fade everything else.
async function traceFrom(mid, { param, field }) {
  const t = await api('trace', { id: mid, ...(param ? { param } : { field }) });
  t.hit = new Set(t.hops.map((h) => `${h.method}:${h.op}`).concat(t.origins.map((o) => `${o.method}:${o.op}`)));
  t.links = t.links.concat(t.origins.filter((o) => o.kind === 'write').map((o) => ({ from: o.method, fp: `op:${o.op}`, to: mid, tp: 'in', kind: 'data', label: `sets ${t.seed.split('.').pop()}` })));
  t.key = `${mid}|${param || ''}|${field || ''}`;
  S.trace = t; S.valueHL = null;
  S.selPort = { node: mid, port: param ? `param:${param}` : `field:${field}` };
  const anchors = new Set(t.links.flatMap((l) => [l.from, l.to]).concat(t.origins.map((o) => o.method)));
  for (const id of [...anchors].slice(0, 12)) if (!G.methods.has(id)) {
    const up = t.links.some((l) => l.to === mid && l.from === id) || t.origins.some((o) => o.method === id);
    await revealMethod(id, { anchor: mid, dir: up ? -1 : 1, silent: true });
  }
  S.focus = mid;
  const n = new Set(t.hops.map((h) => h.method)).size;
  toast(`${t.seed}: ${t.hops.length} step${t.hops.length === 1 ? '' : 's'} in ${n} method${n === 1 ? '' : 's'}${t.origins.length ? ` · set in ${t.origins.length} place${t.origins.length > 1 ? 's' : ''}` : ''}. Esc to clear.`);
  return relayout({ anchor: mid });
}
const onTrace = (mid) => S.trace && (S.trace.methods.includes(mid) || S.trace.links.some((l) => l.from === mid || l.to === mid));

function followValue(mid, param, fromOp = null) {
  const d = mData(mid);
  if (!d) return;
  const start = fromOp != null ? d.ops[fromOp] : d.ops.find((o) => o.k === 'INPUT' && o.label === param);
  if (!start) return;
  const ops = new Set([start.i]);
  const vars = new Set(start.defs || []);
  let grew = true;
  while (grew) {
    grew = false;
    for (const o of d.ops) {
      if (ops.has(o.i)) continue;
      if ((o.uses || []).some((u) => vars.has(u))) { ops.add(o.i); grew = true; for (const v of o.defs || []) vars.add(v); }
    }
  }
  // uses inside a call chain receiver are ops that mention the var in their expression
  for (const o of d.ops) if (!ops.has(o.i) && o.expr && [...vars].some((v) => new RegExp(`\\b${v.replace(/[@$]/g, '\\$&')}\\b`).test(o.expr))) ops.add(o.i);
  S.valueHL = { method: mid, ops, src: start.i };
  S.selPort = param ? { node: mid, port: `param:${param}` } : null;
  const m = G.methods.get(mid);
  if (m && m.tier !== 'flow' && m.tier !== 'source') m.bias = Math.max(m.bias, 1 + (m.tier === 'stub' ? 1 : 0));
  S.focus = mid;
  toast(`${param || start.label}: flows into ${ops.size - 1} operation(s)`);
  return relayout({ anchor: mid });
}

async function revealCallers(mid, el) {
  const d = mData(mid);
  const callers = (d?.callers || []);
  if (!callers.length) return toast('No callers found in the index (may be invoked dynamically, by the framework, or by routes).');
  const direct = callers.filter((c) => !c.from.endsWith('::lifecycle'));
  const lifecycle = callers.filter((c) => c.from.endsWith('::lifecycle'));
  if (direct.length <= 6) {
    for (const c of direct) await revealMethod(c.from, { anchor: mid, dir: -1, silent: true });
    if (lifecycle.length) toast(`Also invoked by the framework lifecycle: ${lifecycle.map((c) => c.event).join(', ')}`);
    S.focus = mid;
    return relayout({ anchor: mid });
  }
  popover(el, `${direct.length} callers`, direct.map((c) => ({ label: c.from, act: async () => revealMethod(c.from, { anchor: mid, dir: -1 }) })));
}

async function revealConsumers(mid, field, el) {
  S.selPort = { node: mid, port: field ? `field:${field}` : 'ret' };
  const key = `${headRev()}|${mid}|${field}`;
  if (!cache.consumers.has(key)) cache.consumers.set(key, api('consumers', { id: mid, field: field || '', rev: headRev() }));
  let cons = await cache.consumers.get(key);
  if (S.pr && S.view !== 'after') {
    // a removed field's consumers live in the base revision too
    const b = await api('consumers', { id: mid, field: field || '', rev: S.pr.base });
    for (const c of b) if (!cons.some((x) => x.from === c.from)) cons = [...cons, { ...c, baseOnly: true }];
  }
  if (!cons.length) { toast(field ? `No consumer reads :${field} of this result` : 'No callers use the returned value'); return relayout({ anchor: mid }); }
  for (const c of cons.slice(0, 8)) await revealMethod(c.from, { anchor: mid, dir: -1, silent: true });
  // highlight the exact field reads in each consumer
  const first = cons[0];
  if (field) for (const c of cons.slice(0, 8)) { const cm = G.methods.get(c.from); if (cm && c.uses?.length) cm.bias = Math.max(cm.bias, 1); }
  if (field && first.uses?.length) {
    const d = mData(first.from);
    const ops = new Set([first.op]);
    for (const u of first.uses) for (const o of d?.ops || []) if (o.loc && o.loc[0] === u.loc[0]) ops.add(o.i);
    S.valueHL = { method: first.from, ops, src: first.op };
  }
  S.projection = S.projection === 'execution' ? 'data' : S.projection; syncProjectionButtons();
  toast(field ? `:${field} is read by ${cons.length} consumer(s)${cons.length > 8 ? ' (showing 8)' : ''}; other members stay hidden` : `${cons.length} caller(s) use the result`);
  return relayout({ anchor: mid });
}

async function revealWrite(mid, i) {
  const d = mData(mid);
  const o = d.ops[i];
  if (o.table) await revealBox('table', `table:${o.table}`, { anchor: mid });
  const cbs = d.lifecycle?.[i] || [];
  for (const cb of cbs.slice(0, 8)) if (cb.target) await revealMethod(cb.target, { anchor: mid, dir: 1, silent: true });
  if (cbs.length) toast(`${o.label} triggers ${cbs.length} lifecycle callback(s): ${cbs.map((c) => c.method).join(', ')}`);
  else if (d.skipped?.[i]?.length) toast(`${o.label} bypasses callbacks and validations (${d.skipped[i].map((c) => c.method).join(', ')} will NOT run)`);
  if (S.projection === 'execution' && o.table) { S.projection = 'all'; syncProjectionButtons(); }
  return relayout({ anchor: mid });
}

async function revealReads(mid, el) {
  const d = mData(mid);
  const tables = [...new Set(d.ports.reads.map((o) => o.table).filter(Boolean))];
  popover(el, 'Reads', [
    ...tables.map((t) => ({ label: `⛁ ${t}`, act: async () => { await revealBox('table', `table:${t}`, { anchor: mid }); S.projection = S.projection === 'execution' ? 'state' : S.projection; syncProjectionButtons(); relayout({ anchor: mid }); } })),
    ...d.ports.reads.map((o) => ({ label: `${o.label}  (line ${o.loc?.[0]})`, act: () => followValue(mid, null, o.i) })),
  ]);
}

async function revealThrow(mid, i) {
  const d = mData(mid);
  for (const c of (d.callers || []).slice(0, 6)) if (!c.from.endsWith('::lifecycle')) await revealMethod(c.from, { anchor: mid, dir: -1, silent: true });
  S.projection = 'failure'; syncProjectionButtons();
  toast(`Failure projection: where ${d.ops[i].exc} propagates`);
  return relayout({ anchor: mid });
}

function showUnknown(mid, el) {
  const d = mData(mid);
  const ops = d.ops.filter((o) => o.unknown);
  popover(el, `${ops.length} unresolved operations (receiver type or target unknown)`, ops.map((o) => ({ label: `${o.label}  · line ${o.loc?.[0]}${o.framework ? '  (framework?)' : ''}`, act: () => followValue(mid, null, o.i) })));
}
function showMoreCalls(mid, el) {
  const d = mData(mid);
  const ts = [...new Set(d.ports.calls.map((o) => o.target).filter((t) => t && !G.methods.has(t)))];
  popover(el, 'Resolved calls', ts.map((t) => ({ label: t, act: () => revealMethod(t, { anchor: mid, dir: 1 }) })));
}
async function showHiddenMembers(cid, el) {
  const e = await getEntity(cid, headRev());
  const b = G.boxes.get(cid);
  const items = e.memberContracts.filter((c) => c && !b.members.includes(c.id)).sort((x, y) => weight(y) - weight(x));
  popover(el, `${items.length} members not shown — pick only what you need`, [
    ...(e.callbacks.length ? [{ label: `⟲ lifecycle callbacks (${e.callbacks.length})`, act: async () => { for (const cb of e.callbacks) if (cb.target) await revealMethod(cb.target, { anchor: cid, dir: 0, silent: true }); relayout({ anchor: cid }); } }] : []),
    ...items.map((c) => ({ label: `${c.singleton ? '.' : '#'}${c.name}  ${c.visibility !== 'public' ? '(' + c.visibility + ')' : ''}  ${c.ports.writes.length ? '✎' : ''}${c.ports.spawns.length ? '⇢' : ''}`, act: () => revealMethod(c.id, { anchor: cid, dir: 0 }) })),
  ]);
}

let pop = null;
function popover(anchorEl, title, items) {
  closePopover();
  pop = document.createElement('div');
  pop.className = 'popover';
  pop.innerHTML = `<div class="ph">${esc(title)}</div>` + items.slice(0, 300).map((it, i) => `<div class="pi" data-i="${i}">${esc(it.label)}</div>`).join('');
  const r = anchorEl.getBoundingClientRect();
  pop.style.left = `${Math.min(window.innerWidth - 300, r.left)}px`;
  pop.style.top = `${Math.min(window.innerHeight - 200, r.bottom + 4)}px`;
  pop.addEventListener('click', (e) => { const i = e.target.closest('.pi')?.dataset.i; if (i != null) { items[+i].act(); closePopover(); } });
  document.body.appendChild(pop);
}
function closePopover() { pop?.remove(); pop = null; }
document.addEventListener('pointerdown', (e) => { if (pop && !e.target.closest('.popover')) closePopover(); });

let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3800); }

// ------------------------------------------------------------------ search
const sInput = $('#search'), sRes = $('#results');
let sItems = [], sSel = 0, sTimer;
sInput.addEventListener('input', () => { clearTimeout(sTimer); sTimer = setTimeout(doSearch, 90); });
sInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { sSel = Math.min(sItems.length - 1, sSel + 1); drawResults(); e.preventDefault(); }
  if (e.key === 'ArrowUp') { sSel = Math.max(0, sSel - 1); drawResults(); e.preventDefault(); }
  if (e.key === 'Enter' && sItems[sSel]) openResult(sItems[sSel]);
  if (e.key === 'Escape') { sRes.hidden = true; sInput.blur(); }
});
async function doSearch() {
  const q = sInput.value;
  if (!q.trim()) { sRes.hidden = true; return; }
  sItems = await api('search', { q, rev: headRev() });
  sSel = 0; drawResults();
}
function drawResults() {
  sRes.hidden = !sItems.length;
  sRes.innerHTML = sItems.map((r, i) => `<div class="res ${i === sSel ? 'sel' : ''}" data-i="${i}"><span class="ty">${r.type}</span><span class="nm">${esc(r.type === 'method' ? r.id : r.id)}</span><span class="sub">${esc(r.file || '')}${r.n ? ` · ${r.n} members` : ''}${r.lane ? ` · ${r.lane}` : ''}</span></div>`).join('');
}
sRes.addEventListener('click', (e) => { const i = e.target.closest('.res')?.dataset.i; if (i != null) openResult(sItems[+i]); });
async function openResult(r) {
  sRes.hidden = true; sInput.blur();
  if (r.type === 'method') await openMethod(r.id);
  else if (r.type === 'class' || r.type === 'module') await openClass(r.id);
  else if (r.type === 'table') { await revealBox('table', r.id); S.focus = r.id; await relayout({ fit: true }); }
  else if (r.type === 'file') {
    const f = await api('file', { path: r.id, rev: headRev() });
    for (const e of f.entities.slice(0, 4)) await openClass(e, { keepCamera: true, noNeighbors: f.entities.length > 1 });
    await relayout({ fit: true });
  }
}

// ------------------------------------------------------------------ panel
// Go to meaning: what a domain concept is, read from its definition (server/meaning.js).
// ---- product primer + glossary (plain language, once per repo) ----
let PRIMER = null;
async function loadPrimer(generate = false) {
  if (PRIMER?.product || (PRIMER?.pending && generate)) return PRIMER;
  if (generate) PRIMER = { ...(PRIMER || {}), pending: true };
  const p = await api('primer', { rev: headRev(), mode: generate ? 'generate' : 'cached' }).catch((e) => ({ error: String(e) }));
  PRIMER = p;
  if (p.product) { GLOSS = null; measureCache.clear(); renderAll(); }
  if (S.primerOpen) renderPanel();
  return p;
}
let GLOSS = null;
function glossary() {
  if (GLOSS || !PRIMER?.glossary) return GLOSS || [];
  GLOSS = PRIMER.glossary.flatMap((g) => [g.term, ...(g.aka || [])].filter((w) => w && w.length > 2).map((w) => ({ w: w.toLowerCase(), g }))).sort((a, b) => b.w.length - a.w.length);
  return GLOSS;
}
// underline glossary words in summary text; hover gives the plain definition. A term
// you have hovered is "known" and is no longer underlined (remembered per repo).
const knownKey = () => `spatial.known.${S.repo}`;
const KNOWN = { set: null };
const known = () => (KNOWN.set ||= new Set(JSON.parse(localStorage.getItem(knownKey()) || '[]')));
document.addEventListener('mouseover', (ev) => {
  const t = ev.target.closest?.('.gterm[data-term]');
  if (!t || known().has(t.dataset.term)) return;
  known().add(t.dataset.term);
  localStorage.setItem(knownKey(), JSON.stringify([...known()]));
});
function gloss(text) {
  let h = esc(text);
  const G2 = glossary();
  if (!G2.length) return h;
  const done = new Set(known());
  for (const { w, g } of G2) {
    if (done.has(g.term)) continue;
    const re = new RegExp(`\\b(${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?)\\b(?![^<]*>)`, 'i');
    if (re.test(h)) { h = h.replace(re, `<span class="gterm" data-term="${esc(g.term)}" title="${esc(g.term)}: ${esc(g.plain)}"${g.model ? ` data-meaning="${esc(g.model)}"` : ''}>$1</span>`); done.add(g.term); }
  }
  return h;
}
async function openPrimer() {
  S.meaning = null; S.primerOpen = true; renderPanel();
  await loadPrimer(true);
}
function primerPanel(p) {
  p.hidden = false;
  const x = PRIMER || {};
  const body = x.product
    ? `<p class="pprod">${esc(x.product)}</p><p>${esc(x.primer)}</p>
       ${x.activities?.length ? `<div class="sec">What people do</div>${x.activities.map((a) => `<div class="pact"><b>${esc(a.name)}</b> ${esc(a.plain)}</div>`).join('')}` : ''}
       <div class="sec">Words to know</div>${(x.glossary || []).map((g) => `<div class="pgl"><span class="${g.model ? 'gterm' : ''}"${g.model ? ` data-meaning="${esc(g.model)}"` : ''}>${esc(g.term)}</span>${g.aka?.length ? ` <span class="muted">(${esc(g.aka.join(', '))})</span>` : ''}<div>${esc(g.plain)}</div></div>`).join('')}
       <div class="mby">Written by ${esc(x.model || 'Claude')} from the README, docs, the product's own UI text and its core data types.</div>`
    : x.pending ? `<div class="mplain muted">Reading the README, docs and UI text…</div>`
    : x.error ? `<div class="mplain muted">${x.error === 'no-credentials' ? 'Needs Anthropic credentials (ant auth login), then restart the server.' : esc(x.error)}</div>${x.detail ? `<div class="mdet">${esc(x.detail)}</div>` : ''}`
    : '';
  p.innerHTML = `<button class="x" data-x>×</button><h3>About this product</h3>${body}`;
  $('[data-x]', p).onclick = () => { S.primerOpen = false; p.hidden = true; renderPanel(); };
}
async function openMeaning(id) {
  S.primerOpen = false;
  S.meaning = { id, data: null };
  renderPanel();
  try { S.meaning.data = await api('meaning', { id }); } catch { S.meaning.data = { error: true }; }
  if (S.meaning?.id !== id) return;
  renderPanel();
  if (!S.meaning.data?.id) return;
  S.meaning.plain = 'loading';
  try { S.meaning.plain = await api('explain', { id }); } catch { S.meaning.plain = { error: 'request failed' }; }
  if (S.meaning?.id === id) renderPanel();
}
function plainHTML(x) {
  if (!x) return '';
  if (x === 'loading') return `<div class="mplain muted">Writing a plain-language summary…</div>`;
  const det = x.detail ? `<div class="mdet">${esc(x.detail)}</div>` : '';
  if (x.error === 'no-sdk') return `<div class="mplain muted">Plain-language summary is off: run <code>npm install</code> in spatial-explorer, then restart the server.${det}</div>`;
  if (x.error === 'no-credentials') return `<div class="mplain muted">Plain-language summary is off: run <code>ant auth login</code> or set <code>ANTHROPIC_API_KEY</code>.${det}</div>`;
  if (x.error) return `<div class="mplain muted">No summary (${esc(x.error)}).${det}</div>`;
  return `<div class="mplain"><p>${esc(x.summary)}</p>${x.example ? `<p class="muted">e.g. ${esc(x.example)}</p>` : ''}${x.terms?.length ? `<div class="mterms">${x.terms.map((t) => `<div><b>${esc(t.term)}</b> ${esc(t.means)}</div>`).join('')}</div>` : ''}<div class="mby">Written by ${esc(String(x.model || 'Haiku'))} from the facts below${x.cached ? '' : ` · ${x.usage?.in || 0}+${x.usage?.out || 0} tokens`}</div></div>`;
}
function meaningPanel(p) {
  const { id, data: d } = S.meaning;
  p.hidden = false;
  const close = `<button class="x" data-x>×</button>`;
  if (!d) { p.innerHTML = `${close}<h3>${esc(id)}</h3><div class="muted">reading…</div>`; }
  else if (d.error || !d.id) { p.innerHTML = `${close}<h3>${esc(id)}</h3><div class="muted">No definition found in this repo.</div>`; }
  else {
    const ty = (t) => t && /^[A-Z]/.test(t) ? `<span class="mlink" data-meaning="${esc(t)}">${esc(t)}</span>` : `<span class="muted">${esc(t || '')}</span>`;
    const ln = (x) => `<span class="mline" title="${esc(x.file)}:${x.line}">${x.line}</span>`;
    const sec = (title, body) => body ? `<h4>${title}</h4>${body}` : '';
    p.innerHTML = `${close}<div class="meaning">
      <h3>${esc(d.id.split('::').pop())}</h3>
      <div class="muted">${d.kind === 'record' ? `stored record · <code>${esc(d.table)}</code>` : esc(d.kind || '')} · ${esc(d.file)}</div>
      ${d.about ? `<p class="mabout">${esc(d.about)}</p>` : ''}
      ${plainHTML(S.meaning.plain)}
      ${sec('Connects', d.fields.filter((f) => f.link).map((f) => `<div class="mrow"><b>${esc(f.name)}</b> → ${ty(f.type)}</div>`).join('') + d.links.slice(0, 6).map((l) => `<div class="mrow"><span class="muted">${esc(l.kind.replace(/_/g, ' '))}</span> <b>${esc(l.name)}</b>${l.type ? ` → ${ty(l.type)}` : ''}</div>`).join(''))}
      ${sec('Holds', d.fields.filter((f) => !f.link).map((f) => `<span class="mchip">${esc(f.name)}${f.type ? ` <i>${esc(f.type)}</i>` : ''}</span>`).join(''))}
      ${sec('Rules', d.rules.map((r) => `<div class="mrule">${ln(r)}<div><div>${esc(r.text)}</div>${r.cond ? `<div class="muted">${esc(r.cond)}</div>` : ''}</div></div>`).join(''))}
      ${sec('Limits', d.constants.map((c) => `<div class="mrow"><code>${esc(c.text)}</code></div>`).join(''))}
      ${sec('When saved', d.lifecycle.map((c) => `<div class="mrow"><span class="muted">${esc(c.event)}</span> ${esc(c.what)}</div>`).join(''))}
      ${sec('Named sets', d.scopes.map((x) => `<span class="mchip">${esc(x.name)}</span>`).join(''))}
      <div class="muted msrc">Read from the model, its validators and the app's English messages. ${d.usage.writes} places write it, ${d.usage.reads} read it.</div>
    </div>`;
  }
  $('[data-x]', p).onclick = () => { S.meaning = null; p.hidden = true; renderPanel(); };
}

function renderPanel() {
  const p = $('#panel');
  if (S.primerOpen) return primerPanel(p);
  if (S.meaning) return meaningPanel(p);
  if (S.pr) return renderPRPanel(p);
  const id = S.focus;
  if (!id || !G.methods.has(id)) { p.hidden = true; return; }
  const d = mData(id);
  if (!d) { p.hidden = true; return; }
  p.hidden = false;
  const unk = d.ops.filter((o) => o.unknown);
  const lc = Object.entries(d.lifecycle || {}).flatMap(([i, cbs]) => cbs.map((c) => ({ ...c, op: d.ops[i] })));
  p.innerHTML = `<button class="x" data-x>×</button><h3><code>${esc(id)}</code></h3>
    <div class="muted">${esc(d.file)}:${d.loc[0]}–${d.loc[2]} · ${d.ops.length} IR ops · ${d.callers.length} callers</div>
    <h4>Contract</h4>
    <div>in: ${d.params.map((x) => `<code>${esc(x.name)}</code>`).join(' ') || '<span class="muted">none</span>'}</div>
    <div>out: <code>${esc(d.returns.kinds.join('|') || 'nil')}</code> ${d.returns.fields.map((f) => `<code>:${esc(f)}</code>`).join(' ')}</div>
    ${lc.length ? `<h4>Lifecycle (framework-invoked)</h4>${lc.map((c) => `<div class="item" data-reveal="${esc(c.target || '')}"><div class="t"><span class="cat lifecycle">${esc(c.event)}</span>${esc(c.method)}</div><div class="s">via ${esc(c.op.label)} · declared in ${esc(c.declared_in)}${c.if ? ` · if ${esc(c.if)}` : ''}</div></div>`).join('')}` : ''}
    ${d.skipped && Object.keys(d.skipped).length ? `<h4>Bypassed lifecycle</h4>${Object.entries(d.skipped).map(([i, cbs]) => `<div class="item"><div class="t">${esc(d.ops[i].label)}</div><div class="s">skips: ${esc(cbs.map((c) => `${c.event} ${c.method}`).join(', ') || '(no callbacks declared)')} · no validations</div></div>`).join('')}` : ''}
    <h4>Uncertainty</h4>
    <div class="muted">${unk.length} unresolved operation(s)${unk.length ? ': ' : ''}${unk.slice(0, 12).map((o) => `<code>${esc(o.label)}</code>`).join(' ')}</div>
    <h4>Tests</h4><div id="tests" class="muted">searching…</div>`;
  $('[data-x]', p).onclick = () => { p.hidden = true; };
  for (const it of $$('[data-reveal]', p)) it.onclick = () => it.dataset.reveal && revealMethod(it.dataset.reveal, { anchor: id });
  api('tests', { id, rev: headRev() }).then((ts) => {
    const el = $('#tests', p);
    if (el) el.innerHTML = ts.length ? ts.map((t) => `<div class="item"><div class="t">${esc(t.file)}</div><div class="s">lines ${t.lines.join(', ') || '—'}</div></div>`).join('') : 'No tests mention this method.';
  }).catch(() => {});
}

function renderPRPanel(p) {
  p.hidden = false;
  const pr = S.pr;
  const ms = Object.values(pr.methods).filter((d) => d.status !== 'moved').sort((a, b) => b.significance - a.significance);
  const cc = Object.entries(pr.classChanges);
  const describe = (c) => {
    const bits = [c.before && `before: ${fmt(c.before)}`, c.after && `after: ${fmt(c.after)}`, c.label, c.lifecycle, c.validations, c.failure, c.multiplicity,
      c.added?.length && `+ ${c.added.map((x) => ':' + x).join(' ')}`, c.removed?.length && `− ${c.removed.map((x) => ':' + x).join(' ')}`,
      c.payload && `payload: ${c.payload.join(', ')}`, c.skippedCallbacks?.length && `skipped callbacks: ${c.skippedCallbacks.map((x) => x.method).join(', ')}`].filter(Boolean);
    return bits.join(' · ');
  };
  p.innerHTML = `<button class="x" data-exit title="Leave review mode">×</button><h3>Change review</h3>
    <div class="muted"><code>${pr.base.slice(0, 8)}</code> → <code>${pr.head.slice(0, 8)}</code> · ${pr.files.length} files · ${pr.summary.changedMethods} methods with behavioral change · ${pr.summary.affected} unchanged but affected</div>
    ${cc.map(([cls, ch]) => `<h4>${esc(cls)}</h4>${ch.map((c) => `<div class="item" data-cls="${esc(cls)}" data-target="${esc(c.target || '')}"><div class="t"><span class="cat ${c.cat}">${c.cat}</span>${esc(c.what)}</div><div class="s">${esc(describe(c))}${c.declared_in ? ` · from ${esc(c.declared_in)}` : ''}</div></div>`).join('')}`).join('')}
    ${ms.map((d) => `<h4>${esc(d.id)} <span class="muted">· ${d.status} · significance ${d.significance}</span></h4>${(d.changes || []).map((c, i) => `<div class="item" data-m="${esc(d.id)}" data-ci="${i}"><div class="t"><span class="cat ${c.cat}">${c.cat}</span>${esc(c.what)}</div><div class="s">${esc(describe(c))}</div></div>`).join('')}`).join('')}
    ${Object.keys(pr.affected).length ? `<h4>Unchanged but possibly affected</h4>${Object.entries(pr.affected).map(([id, rs]) => `<div class="item" data-m="${esc(id)}"><div class="t"><span class="cat affected">affected</span>${esc(id)}</div><div class="s">${esc(rs.map((r) => `${r.reason} (${r.because})`).join('; '))}</div></div>`).join('')}` : ''}`;
  $('[data-exit]', p).onclick = exitPR;
  for (const it of $$('.item[data-m]', p)) it.onclick = async () => {
    const id = it.dataset.m;
    const ch = pr.methods[id]?.changes?.[+it.dataset.ci];
    await revealMethod(id, { focus: true, silent: true });
    const m = G.methods.get(id); m.bias = Math.max(m.bias, 1);
    if (ch?.target) await revealMethod(ch.target, { anchor: id, dir: 1, silent: true });
    if (ch?.movedTo) await revealMethod(ch.movedTo.method, { anchor: id, dir: 1, silent: true });
    if (ch?.op != null) S.valueHL = { method: id, ops: new Set([ch.op, ...(ch.ops || [])]), src: ch.op };
    await relayout({ anchor: id });
    setTimeout(() => fitAll(true, [id, ch?.target, ch?.movedTo?.method].filter((x) => x && G.methods.has(x))), 380);
  };
  for (const it of $$('.item[data-cls]', p)) it.onclick = async () => {
    if (it.dataset.target) await revealMethod(it.dataset.target, { anchor: it.dataset.cls, dir: 0, focus: true });
  };
}
const fmt = (v) => (Array.isArray(v) ? v.join(', ') : String(v));

// ---------------------------------------------------------------- PR mode
$('#primerbtn').onclick = () => openPrimer();
$('#prbtn').onclick = async () => {
  const dlg = $('#prdialog');
  const cs = await api('commits', { n: 60 });
  $('#commitlist').innerHTML = cs.map((c) => `<div class="c" data-sha="${c.sha}"><code>${c.short}</code><span>${esc(c.subject)}</span><span class="muted" style="margin-left:auto">${esc(c.date)}</span></div>`).join('');
  $('#commitlist').onclick = (e) => { const c = e.target.closest('.c'); if (!c) return; $('#baseref').value = `${c.dataset.sha}~1`; $('#headref').value = c.dataset.sha; };
  dlg.showModal();
  dlg.onclose = () => { if (dlg.returnValue === 'go' && $('#headref').value) openPR($('#baseref').value || `${$('#headref').value}~1`, $('#headref').value); };
};

async function openPR(base, head, { keep = false } = {}) {
  toast('Indexing both revisions and computing the semantic diff…');
  const diff = await api('diff', { base, head });
  S.pr = { ...diff, baseRef: base, headRef: head };
  if (!keep) { G.boxes.clear(); G.methods.clear(); }
  S.order = 0;
  $('#prview').hidden = false;
  // materialize: significant changes, their spawn/moved targets, affected consumers; nothing else
  const seed = prSeed(diff);
  S.pr.overflow = seed.overflow;
  const ranked = seed.methods.map((id) => diff.methods[id]);
  for (const d of ranked) {
    await revealMethod(d.id, { silent: true });
    // follow each change's new/removed execution path one hop, so it lands downstream of its cause
    for (const c of d.changes || []) {
      if (c.target && (c.cat === 'async' || c.cat === 'path')) await revealMethod(c.target, { anchor: d.id, dir: 1, silent: true });
      if (c.movedTo) await revealMethod(c.movedTo.method, { anchor: d.id, dir: 1, silent: true });
    }
  }
  for (const [cls, chs] of Object.entries(diff.classChanges)) for (const c of chs) if (c.target) await revealMethod(c.target, { silent: true });
  for (const id of Object.keys(diff.affected).slice(0, 6)) await revealMethod(id, { anchor: ranked[0]?.id, dir: -1, silent: true });
  S.focus = ranked[0]?.id || null;
  await relayout({ fit: true });
}
function exitPR() { S.pr = null; $('#prview').hidden = true; $('#panel').hidden = true; relayout(); }
$('#prview').onclick = (e) => { const v = e.target.dataset.v; if (!v) return; S.view = v; $$('#prview button').forEach((b) => b.classList.toggle('on', b.dataset.v === v)); relayout({ anchor: S.focus }); };

// --------------------------------------------------------------- toolbar etc
function syncProjectionButtons() { $$('#projection button').forEach((b) => b.classList.toggle('on', b.dataset.p === S.projection)); }
$('#projection').onclick = async (e) => {
  const p = e.target.dataset.p; if (!p) return;
  S.projection = p; syncProjectionButtons();
  if (p === 'state') { // reveal tables touched by visible methods
    for (const id of G.methods.keys()) for (const o of mData(id)?.ops || []) if ((o.k === 'WRITE') && o.table) await revealBox('table', `table:${o.table}`, { anchor: id });
  }
  relayout({ anchor: S.focus });
};
// click a folder name to collapse or expand it, like a file tree
lanesEl.addEventListener('pointerdown', (ev) => {
  const t = ev.target.closest('[data-fold]');
  if (!t || S.lens !== 'folders') return;
  ev.stopPropagation(); ev.preventDefault();
  S.folded ||= new Set();
  const p = t.dataset.fold;
  if (S.folded.has(p)) S.folded.delete(p); else S.folded.add(p);
  relayout({ anchor: S.focus });
});
$('#orient').onclick = () => { S.orient = isVertical() ? 'h' : 'v'; syncOrient(); relayout({ anchor: S.focus }); };
document.addEventListener('keydown', (e) => { if ((e.key === 'o' || e.key === 'O') && !e.target.closest('input,select,textarea')) $('#orient').click(); });
$('#lens').innerHTML = Object.entries(LENSES).map(([k, v]) => `<option value="${k}">Group: ${v.label}</option>`).join('');
const savedTheme = localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = savedTheme;
$('#theme').onclick = () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; localStorage.setItem('theme', t); };
async function ensureDomains() {
  if (S.lens !== 'domain' || S.domainsRepo === S.repo) return;
  S.domains = await fetch(`/api/domains?repo=${encodeURIComponent(S.repo)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!S.domains) { toast('Domain grouping needs a server restart (node server/server.js)'); S.domains = { of: {} }; }
  S.domainsRepo = S.repo;
}
$('#lens').onchange = async () => {
  S.lens = $('#lens').value; syncOrient();
  await ensureDomains();
  if (S.lens === 'transaction') { // bring in after-commit callbacks so that region has its members
    const R = txnRoles(); let n = 0;
    for (const [id, r] of R) if (r.k === 'commit' && !G.methods.has(id) && n++ < 4) await revealMethod(id, { anchor: S.focus, dir: 1, silent: true });
  }
  relayout({ anchor: S.focus });
};
$('#explode').onclick = () => {
  S.explode = !S.explode;
  $('#explode').classList.toggle('on', S.explode);
  const f = S.focus && nodeRect(S.focus);
  S.explodeCenter = f ? { x: f.x + f.w / 2, y: f.y + f.h / 2 } : { x: 0, y: 0 };
  if (f && S.explode) { // bring the focus to the middle so its plate is in view
    const vw = stage.clientWidth - ($('#panel').hidden ? 0 : 380), vh = stage.clientHeight;
    S.cam.z = Math.min(S.cam.z, 0.9);
    S.cam.x = vw / 2 - (f.x + f.w / 2) * S.cam.z; S.cam.y = vh * 0.38 - (f.y + f.h / 2) * S.cam.z;
  }
  world.classList.add('anim'); applyCamera(); renderExplode();
  setTimeout(() => world.classList.remove('anim'), 400);
};
$('#fit').onclick = () => fitAll();
// Detail (Auto/Manual + level) and Scope (Uniform/Focus): independent of the camera
function setDetail(mode, level) {
  S.detail = mode; S.rescale = true;
  if (level != null) S.fid = level;
  syncDetailBar();
  relayoutAt(lastPointer);
}
function setScope(scope) { S.scope = scope; S.rescale = true; syncDetailBar(); relayoutAt(lastPointer); }
function syncDetailBar() {
  const bar = $('#detailbar');
  if (!bar) return;
  bar.querySelector('[data-mode="auto"]').classList.toggle('on', S.detail === 'auto');
  bar.querySelector('[data-mode="manual"]').classList.toggle('on', S.detail === 'manual');
  bar.querySelector('.lvl').textContent = S.detail === 'manual' ? FID[S.fid] : 'by space';
  bar.querySelector('[data-scope="uniform"]').classList.toggle('on', S.scope === 'uniform');
  bar.querySelector('[data-scope="focus"]').classList.toggle('on', S.scope === 'focus');
}
$('#detailbar')?.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.mode) setDetail(b.dataset.mode);
  else if (b.dataset.step) setDetail('manual', Math.max(0, Math.min(5, (S.detail === 'manual' ? S.fid : 2) + +b.dataset.step)));
  else if (b.dataset.scope) setScope(b.dataset.scope);
});
$('#clear').onclick = () => { G.boxes.clear(); G.methods.clear(); S.focus = null; S.valueHL = null; S.trace = null; relayout(); };
window.addEventListener('keydown', (e) => {
  if (e.target.closest('input, dialog')) return;
  const m = S.focus && G.methods.get(S.focus);
  if (e.key === '/') { e.preventDefault(); sInput.focus(); sInput.select(); }
  else if (e.key === 'f') fitAll();
  else if (e.key === 'Escape') { S.focus = null; S.valueHL = null; S.selPort = null; S.trace = null; closePopover(); relayout(); }
  else if ((e.key === ']' || e.key === '[') && m && !e.shiftKey) { m.fix = Math.max(0, Math.min(5, (m.fix ?? m.fid ?? 2) + (e.key === ']' ? 1 : -1))); S.rescale = true; relayout({ anchor: m.id }); }
  else if (e.key === ']' || e.key === '[' || e.key === '}' || e.key === '{') { setDetail('manual', Math.max(0, Math.min(5, S.fid + (e.key === ']' || e.key === '}' ? 1 : -1)))); }
  else if (e.key === 'a') setDetail(S.detail === 'auto' ? 'manual' : 'auto');
  else if (e.key === 's') setScope(S.scope === 'focus' ? 'uniform' : 'focus');
  else if (e.key === 'i' && m) inspect(m.id);
  else if (e.key === 'Enter' && m && !panesOpen()) openPanes([m.id]);
  else if (e.key === 'p' && m) { m.pinned = m.fix == null; m.fix = m.pinned ? m.fid : null; S.rescale = true; relayout({ anchor: m.id }); }
  else if (e.key === 'z' && S.focus) fitAll(true, [S.focus]);
  else if ((e.key === 'Backspace' || e.key === 'Delete') && S.focus) { removeNode(S.focus); relayout(); }
});
window.addEventListener('resize', () => onCamera());

$('#legend').remove();
initPanes({ stage, api, repo: () => S.repo, onChange: () => writeHashSoon() });

// --------------------------------------------------------------- URL state
// #repo=shop&open=CheckoutService&pr=HEAD~2..HEAD~1&view=diff&focus=..&z=..
function writeHash() {
  const h = new URLSearchParams();
  h.set('repo', S.repo);
  if (S.pr) { h.set('pr', `${S.pr.baseRef}..${S.pr.headRef}`); h.set('view', S.view); }
  h.set('nodes', [...G.methods.keys()].join(','));
  const tb = [...G.boxes.values()].filter((b) => b.kind !== 'class').map((b) => b.id);
  if (tb.length) h.set('boxes', tb.join(','));
  if (S.focus) h.set('focus', S.focus);
  h.set('proj', S.projection);
  if (S.lens !== 'folders') h.set('lens', S.lens);
  if (S.orient) h.set('orient', S.orient);
  if (S.detail !== 'auto') h.set('detail', `${S.detail}:${S.fid}`);
  if (S.scope !== 'uniform') h.set('scope', S.scope);
  if (panesOpen()) h.set('pane', paneIds().join(','));
  h.set('cam', `${Math.round(S.cam.x)},${Math.round(S.cam.y)},${S.cam.z.toFixed(3)}`);
  history.replaceState(null, '', `#${h}`);
}
let hashT; function writeHashSoon() { clearTimeout(hashT); hashT = setTimeout(writeHash, 300); }

async function boot() {
  const repos = await (await fetch('/api/repos')).json();
  const h = new URLSearchParams(location.hash.slice(1));
  S.repo = h.get('repo') || repos[0]?.name;
  $('#repo').innerHTML = repos.map((r) => `<option ${r.name === S.repo ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
  $('#repo').onchange = () => { location.hash = `repo=${$('#repo').value}`; location.reload(); };
  const info = await api('index', { rev: S.head });
  S.dirs = info.dirs;
  $('#suggest').innerHTML = `<div class="muted">${esc(S.repo)} · ${info.stats.files} files · ${info.stats.entities} classes/modules · ${info.stats.methods} methods · ${info.stats.ops} IR ops · ${info.tables} tables (indexed in ${info.stats.ms} ms)</div>`;
  if (h.get('proj')) { S.projection = h.get('proj'); syncProjectionButtons(); }
  if (h.get('detail')) { const [mo, lv] = h.get('detail').split(':'); S.detail = mo === 'manual' ? 'manual' : 'auto'; if (lv) S.fid = +lv; }
  if (h.get('scope')) S.scope = h.get('scope') === 'focus' ? 'focus' : 'uniform';
  syncDetailBar();
  if (h.get('orient')) S.orient = h.get('orient');
  if (h.get('lens')) { S.lens = h.get('lens'); $('#lens').value = S.lens; await ensureDomains(); }
  syncOrient();
  if (h.get('pr')) {
    const [b, hd] = h.get('pr').split('..');
    S.view = h.get('view') || 'diff';
    $$('#prview button').forEach((x) => x.classList.toggle('on', x.dataset.v === S.view));
    await openPR(b, hd);
  }
  if (h.get('nodes')) {
    for (const id of h.get('nodes').split(',').filter(Boolean)) await revealMethod(id, { silent: true });
    for (const id of (h.get('boxes') || '').split(',').filter(Boolean)) await revealBox(id.startsWith('table:') ? 'table' : 'external', id);
  }
  if (h.get('open')) {
    const o = h.get('open');
    if (/[#.]/.test(o.replace(/::/g, ''))) await openMethod(o); else await openClass(o);
  }
  if (h.get('focus')) S.focus = h.get('focus');
  if (h.get('theme')) document.documentElement.dataset.theme = h.get('theme');
  if (h.get('explode')) setTimeout(() => $('#explode').click(), 500);
  if (h.get('cam')) { const [x, y, z] = h.get('cam').split(',').map(Number); S.cam = { x, y, z }; }
  await relayout({ fit: !h.get('cam') && G.boxes.size > 0 });
  if (h.get('pane')) openPanes(h.get('pane').split(',').filter(Boolean));
  if (h.get('follow')) { const [mid, p] = h.get('follow').split('|'); followValue(mid, p); }
  if (h.get('consumers')) { const [mid, f] = h.get('consumers').split('|'); await revealConsumers(mid, f, document.body); }
  loadPrimer(false);
  window.__ready = true;
}
boot().catch((e) => { console.error(e); toast(String(e.message || e)); });
window.app = { traceFrom, S, G, fitAll, relayout, revealMethod, followValue, revealConsumers, zoomAt, onCamera, openClass, openMethod, openModel, revealWrite, revealBox, levelFor: (id) => levelFor(G.methods.get(id)), scheduleFidelity, setDetail, setScope, inspect, nodeRect: (id) => nodeRect(id), act: (el) => el.click() }; // automation / debugging
