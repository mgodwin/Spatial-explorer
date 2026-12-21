// Behavior map facts for one repo: every entry point with what it changes, grouped by the
// method that does the work (the "core": the one callee that accounts for most of the effects).
// Usage: node experiments/behavior-map/extract.mjs mastodon /tmp/bm.json
import fs from 'node:fs';
import { getIndex, REPOS } from '../../server/server.js';
import { entries, effects, flowIndex } from '../../server/flow.js';
const repo = process.argv[2] || 'mastodon';
const idx = await getIndex(repo, process.env.REV || undefined);
const root = REPOS[repo];
const F = flowIndex(idx, root);
const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const real = (it) => it.type !== 'cascade' && !it.maybe && it.type !== 'cache' && !(it.type === 'redis');
const fxOf = (id) => effects(idx, root, id, { maxNodes: 600 });
const weight = (id) => fxOf(id).items.filter(real).length;
// follow single dominant callees down: entry -> controller helper -> Service#call
function core(id, depth = 0) {
  const w = weight(id);
  if (!w || depth > 3) return id;
  let best = null, bw = 0;
  for (const e of F.out.get(id) || []) {
    if (!e.to || e.kind !== 'call' || e.conf === 'override' || e.to === id) continue;
    if (new Set((F.inn.get(e.to) || []).map((x) => x.from)).size > 14) continue; // a helper used all over, not the work itself
    const ww = weight(e.to);
    if (ww > bw) { bw = ww; best = e.to; }
  }
  // the callee must do all of the writing: if the caller also saves records itself, it is the work
  const writes = (x) => new Set(fxOf(x).items.filter((it) => it.type === 'db' && !it.maybe && !it.later).map((it) => `${it.model}|${it.op}`));
  if (best) { const mine = writes(id), theirs = writes(best); for (const k of mine) if (!theirs.has(k)) best = null; }
  // a method that writes a record itself that the callee doesn't is doing its own work (delete a team, then each of its websites)
  if (best) { const theirs = new Set(fxOf(best).items.filter(real).map((it) => it.model)); if ((F.out.get(id) || []).some((e) => e.kind === 'write' && !theirs.has(e.model))) return id; }
  if (best && bw >= 0.6 * w && ownerOf(best) !== ownerOf(id)) return core(best, depth + 1);
  if (best && bw >= 0.6 * w && depth === 0) return core(best, depth + 1); // own helper (e.g. a private do_x)
  return id;
}
const out = [];
for (const e of entries(idx, root)) {
  if (e.id.startsWith('rake:')) continue;
  const m = idx.methods.get(e.id);
  const c = core(e.id);
  out.push({ ...e, file: m?.file, line: m?.loc?.[0], core: c, coreLane: idx.entities.get(ownerOf(c))?.lane, weight: weight(e.id) });
}
// Why a step happens: the conditions (if / else / rescue / when) on each call along its path, from the IR's guards.
const condsAt = (m, opIdx) => (m?.ops?.[opIdx]?.guard || []).map(([d, br]) => {
  const lab = m.ops[d]?.label || '';
  if (/^rescue/.test(br)) return `if something fails (${br})`;
  if (br === 'then') return lab; if (br === 'else') return `not: ${lab}`; return `${lab} ${br}`;
}).filter((x) => x && !/^rescue boundary/.test(x));
function whyOf(it) {
  const hops = [], path = it.path || [];
  for (let i = 0; i < path.length - 1; i++) {
    const m = idx.methods.get(path[i]), e = (F.out.get(path[i]) || []).find((x) => x.to === path[i + 1]);
    hops.push({ in: path[i], call: e?.label || path[i + 1].split(/[#.]/).pop(), at: m ? `${m.file}:${e?.line || m.loc?.[0]}` : null, when: e?.op != null ? condsAt(m, e.op) : [], how: e?.kind && e.kind !== 'call' ? e.kind : undefined });
  }
  const vm = idx.methods.get(it.via);
  const op = vm?.ops?.findIndex((o) => o.loc?.[0] === it.line && o.k !== 'DECIDE');
  hops.push({ in: it.via, call: vm?.ops?.[op]?.label || null, at: vm ? `${vm.file}:${it.line}` : null, when: op >= 0 ? condsAt(vm, op) : [] });
  return hops;
}
const cores = {};
for (const c of new Set(out.map((x) => x.core))) {
  const r = fxOf(c);
  const m = idx.methods.get(c);
  cores[c] = { file: m?.file, line: m?.loc?.[0], methods: r.methods, truncated: r.truncated, fx: r.items.filter((it) => it.type !== 'cascade' && !it.maybe).map((it) => ({ type: it.type, model: it.model, op: it.op, name: it.name, later: it.later, tx: it.tx, escapes: it.escapes, via: it.via, line: it.line, hops: it.path.length, path: it.path, why: whyOf(it), file: idx.methods.get(it.via)?.file, cols: it.columns })), cascades: r.items.filter((it) => it.type === 'cascade').map((it) => ({ model: it.model, chain: it.chain })) };
}
const models = idx.data.entities.filter((x) => x.lane === 'model').map((x) => ({ id: x.id, file: x.files?.[0], line: x.locs?.[0]?.[1], table: F.columns.tableOf(x.id) || x.table, cols: [...(F.columns.colsOf?.(x.id) || F.columns.tables.get(F.columns.tableOf(x.id)) || idx.data.tables?.[x.table] || [])], assocs: (x.rails?.associations || []).map((a) => a.name) }));
// the IR of every method a step's path runs through, for a flowchart per method (kind, label, guard, line, target, end line)
const methods = {};
for (const c of Object.values(cores)) for (const f of c.fx) for (const x of f.why || []) {
  if (methods[x.in]) continue; const m = idx.methods.get(x.in); if (!m) continue;
  methods[x.in] = { file: m.file, loc: [m.loc?.[0], m.loc?.[2]], ops: (m.ops || []).map((o) => [o.k, o.label, o.guard || null, o.loc?.[0] || null, o.target || (F.out.get(x.in) || []).find((e) => e.op === m.ops.indexOf(o) && e.to)?.to || null, o.loc?.[2] || null]) };
}
fs.writeFileSync(process.argv[3] || '/tmp/bm.json', JSON.stringify({ repo, sha: idx.sha, entries: out, cores, models, methods }));
process.exit(0);
