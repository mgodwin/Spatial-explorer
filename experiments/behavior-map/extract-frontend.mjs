// Behavior map facts for a browser app (React): every way in (what a person does on a screen, a component
// appearing, a live update or browser event) with what it changes, grouped by the method that does the work.
// Same "core" rule as extract.mjs; adds the screens, which components show each store, and the undo paths.
// Usage: node experiments/behavior-map/extract-frontend.mjs focalboard /tmp/fbm.json
import fs from 'node:fs';
import { getIndex, REPOS } from '../../server/server.js';
import { entries, effects, flowIndex } from '../../server/flow.js';
const repo = process.argv[2] || 'focalboard';
const idx = await getIndex(repo);
const root = REPOS[repo];
const F = flowIndex(idx, root);
const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const fxOf = (id) => effects(idx, root, id, { maxNodes: 600 });
const real = (it) => it.type !== 'cascade' && !it.maybe;
const weight = (id) => fxOf(id).items.filter(real).length;
const M = (id) => idx.methods.get(id);
// follow single dominant callees down: click handler -> component helper -> Mutator#deleteBlock
function core(id, depth = 0) {
  const w = weight(id);
  if (!w || depth > 3) return id;
  let best = null, bw = 0;
  for (const e of F.out.get(id) || []) {
    if (!e.to || e.kind !== 'call' || e.to === id || e.sometimes) continue;
    if (new Set((F.inn.get(e.to) || []).map((x) => x.from)).size > 14) continue; // a helper used all over (patchBlock), not the work itself
    const ww = weight(e.to);
    if (ww > bw) { bw = ww; best = e.to; }
  }
  if (best) { const theirs = new Set(fxOf(best).items.filter(real).map((it) => `${it.type}|${it.model || it.name}`)); if (fxOf(id).items.filter(real).some((it) => it.via === id && !theirs.has(`${it.type}|${it.model || it.name}`))) return id; }
  // descend only while the callee still does every kind of work this one does (a store-refresh helper is not the core of "duplicate a card", which also calls the server)
  const kinds = (x) => new Set(fxOf(x).items.filter(real).map((it) => it.type));
  if (best && bw >= 0.6 * w && [...kinds(id)].every((k) => kinds(best).has(k))) return core(best, depth + 1);
  return id;
}
// has an undo path: somewhere below, a function is handed over as the callee's undo (undoManager.perform(redo, undo))
function hasUndo(id) {
  const seen = new Set([id]); let q = [id];
  while (q.length && seen.size < 600) { const n = []; for (const x of q) for (const e of F.out.get(x) || []) { if (e.sometimes) return true; if (e.to && !seen.has(e.to)) { seen.add(e.to); n.push(e.to); } } q = n; }
  return false;
}
const raw = idx.data;
const comp = (id) => { const m = M(id); return m?.inner || m?.ui?.component || id; };
const out = [];
for (const e of entries(idx, root)) {
  const m = M(e.id);
  if (!m?.route || !/^(ui|event)$/.test(m.route.kind)) continue;
  const c = core(e.id);
  out.push({ ...e, source: m.route.source, file: m.file, line: m.loc?.[0], core: c, weight: weight(e.id), undo: hasUndo(e.id), ui: m.ui || null, component: comp(e.id), alsoFrom: m.alsoFrom });
}
const cores = {};
for (const c of new Set(out.map((x) => x.core))) {
  const r = fxOf(c);
  const m = M(c);
  cores[c] = { file: m?.file, line: m?.loc?.[0], methods: r.methods, undo: hasUndo(c),
    fx: r.items.filter((it) => it.type !== 'cascade' && (!it.maybe || it.sometimes)).map((it) => ({ type: it.type, model: it.model, op: it.op, name: it.name, sometimes: it.sometimes || undefined, via: it.via, line: it.line, hops: it.path.length, file: M(it.via)?.file })) };
}
// components: which screens show them, which stores they read (their own reads and their inner functions')
const components = {};
const compOf = new Map();
for (const m of idx.methods.values()) {
  const c = m.inner || m.ui?.component || (m.renders || m.screens ? m.id : null);
  if (!c) continue;
  compOf.set(m.id, c);
}
for (const m of idx.methods.values()) {
  const c = compOf.get(m.id);
  if (!c) continue;
  const reads = m.ops.filter((o) => o.k === 'READ' && o.store).map((o) => o.model);
  const k = components[c] ||= { name: (M(c)?.name === 'render' ? M(c).owner.split('::').pop() : M(c)?.name) || c, file: M(c)?.file, line: M(c)?.loc?.[0], screens: M(c)?.screens || [], reads: [] };
  for (const r of reads) if (!k.reads.includes(r)) k.reads.push(r);
}
const stores = (raw.ui?.stores || []).map((id) => { const e = idx.entities.get(id); return { id, name: e.name, file: e.files[0], line: e.locs?.[0]?.[1], reducers: e.store?.reducers || [], fields: raw.tables?.[e.table] || [] }; });
fs.writeFileSync(process.argv[3] || '/tmp/fbm.json', JSON.stringify({ repo, sha: idx.sha, entries: out, cores, components, stores, screens: raw.ui?.screens || [] }));
console.log(`${out.length} ways in, ${out.filter((x) => x.weight).length} change something, ${Object.keys(cores).length} cores, ${stores.length} stores`);
process.exit(0);
