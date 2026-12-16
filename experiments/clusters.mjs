// Experiment: deterministic coupling clusters over the behavioral IR.
// Nodes are entities (classes/modules). Edges come only from the IR: calls,
// records written/read, jobs spawned. Hubs (Account, Status...) are damped by
// inverse degree so they don't swallow everything. Louvain modularity groups.
// Usage: node experiments/clusters.mjs mastodon [focus ...]
import { getIndex } from '../server/server.js';

const repo = process.argv[2] || 'mastodon';
const focus = process.argv.slice(3);
const idx = await getIndex(repo);
const ents0 = idx.data.entities.filter((e) => !process.env.APP_ONLY || (e.files[0] || '').startsWith('app/'));
// plumbing: base classes / mixins shared by many entities organize code, not behavior
const sharers = new Map();
for (const e of idx.data.entities) for (const a of [e.superclass_id, ...(e.include_ids || [])]) if (a) sharers.set(a, (sharers.get(a) || 0) + 1);
const PLUMB = new Set([...sharers].filter(([, n]) => n >= 8).map(([a]) => a));
const ents = ents0.filter((e) => !PLUMB.has(e.id));
const id2i = new Map(ents.map((e, i) => [e.id, i]));
const owner = (mid) => mid && mid.split(/[#.]/)[0];

// raw relations
const raw = new Map(); // "a|b" -> {w, why:Set}
function rel(a, b, w, why) {
  if (a === b || !id2i.has(a) || !id2i.has(b)) return;
  const k = a < b ? `${a}|${b}` : `${b}|${a}`;
  const r = raw.get(k) || { w: 0, why: new Set() };
  r.w += w; r.why.add(why); raw.set(k, r);
}
for (const m of idx.data.methods) {
  const a = owner(m.id);
  for (const o of m.ops) {
    if (o.k === 'CALL' && o.target) rel(a, owner(o.target), 1, 'calls');
    else if (o.k === 'SPAWN' && o.target) rel(a, owner(o.target), 2, 'starts');
    else if (o.k === 'WRITE' && o.model) rel(a, o.model, 1.5, 'writes');
    else if (o.k === 'READ' && o.model) rel(a, o.model, 0.5, 'reads');
  }
}
for (const [mdl, cbs] of idx.callbacks) for (const cb of cbs) if (cb.target) rel(mdl, owner(cb.target), 1, 'callback');


// damp hubs: weight / sqrt(deg_a * deg_b)
const deg = new Map();
for (const k of raw.keys()) for (const x of k.split('|')) deg.set(x, (deg.get(x) || 0) + 1);
const N = ents.length;
const adj = Array.from({ length: N }, () => new Map());
let total = 0;
for (const [k, r] of raw) {
  const [a, b] = k.split('|');
  const w = Math.log1p(r.w) / Math.sqrt(deg.get(a) * deg.get(b));
  const i = id2i.get(a), j = id2i.get(b);
  adj[i].set(j, (adj[i].get(j) || 0) + w); adj[j].set(i, (adj[j].get(i) || 0) + w);
  total += 2 * w;
}

// Louvain (deterministic order)
function louvain(adj) {
  const n = adj.length;
  let comm = adj.map((_, i) => i);
  const k = adj.map((m) => [...m.values()].reduce((s, v) => s + v, 0));
  const m2 = k.reduce((s, v) => s + v, 0) || 1;
  const tot = [...k];
  let moved = true, rounds = 0;
  while (moved && rounds++ < 30) {
    moved = false;
    for (let i = 0; i < n; i++) {
      const ci = comm[i];
      const links = new Map();
      for (const [j, w] of adj[i]) if (j !== i) links.set(comm[j], (links.get(comm[j]) || 0) + w);
      tot[ci] -= k[i];
      let best = ci, bestGain = (links.get(ci) || 0) - tot[ci] * k[i] / m2;
      for (const [c, w] of links) {
        const g = w - tot[c] * k[i] / m2;
        if (g > bestGain + 1e-12) { best = c; bestGain = g; }
      }
      tot[best] += k[i];
      if (best !== ci) { comm[i] = best; moved = true; }
    }
  }
  return comm;
}
let level = ents.map((_, i) => i);
let g = adj;
for (let pass = 0; pass < 4; pass++) {
  const c = louvain(g);
  const ids = [...new Set(c)]; const re = new Map(ids.map((x, i) => [x, i]));
  level = level.map((x) => re.get(c[x]));
  if (ids.length === g.length) break;
  const ng = Array.from({ length: ids.length }, () => new Map());
  g.forEach((m, i) => { for (const [j, w] of m) { const a = re.get(c[i]), b = re.get(c[j]); ng[a].set(b, (ng[a].get(b) || 0) + w); } });
  g = ng;
}

// report
const groups = new Map();
level.forEach((c, i) => { if (!groups.has(c)) groups.set(c, []); groups.get(c).push(ents[i]); });
const strength = (e) => [...adj[id2i.get(e.id)].values()].reduce((s, v) => s + v, 0);
const folder = (e) => (e.files[0] || '').split('/').slice(0, 3).join('/');
const out = [];
for (const [c, mem] of groups) {
  if (mem.length < 3) continue;
  mem.sort((a, b) => strength(b) - strength(a));
  const roles = {}; for (const e of mem) roles[e.lane || e.kind] = (roles[e.lane || e.kind] || 0) + 1;
  const folders = {}; for (const e of mem) folders[folder(e)] = (folders[folder(e)] || 0) + 1;
  const topF = Object.entries(folders).sort((a, b) => b[1] - a[1]).slice(0, 3);
  out.push({ c, size: mem.length, core: mem.slice(0, 10).map((e) => e.id), roles, folders: topF, members: mem.map((e) => e.id) });
}
out.sort((a, b) => b.size - a.size);
const singles = [...groups.values()].filter((m) => m.length < 3).reduce((s, m) => s + m.length, 0);
console.log(`plumbing excluded (${PLUMB.size}): ${[...PLUMB].slice(0, 30).join(', ')}`);
console.log(`${repo}: ${N} entities, ${raw.size} relations, ${out.length} groups (>=3), ${singles} in tiny groups`);
for (const o of out.slice(0, 40)) console.log(`\n#${o.c} (${o.size})  roles ${JSON.stringify(o.roles)}\n  core: ${o.core.join(', ')}\n  folders: ${o.folders.map(([f, n]) => f + ' ' + n).join(' · ')}`);
for (const f of focus) {
  const o = out.find((x) => x.members.includes(f));
  console.log(`\nFOCUS ${f} -> #${o?.c} (${o?.size}): ${o?.members.slice(0, 40).join(', ')}`);
}
// second level: recluster the largest group alone (its own hubs removed)
const SUB = process.env.SUB;
if (SUB) {
  const o = out.find((x) => x.members.includes(SUB));
  const hubs = new Set(o.core.slice(0, 2));
  const mem = o.members.filter((x) => !hubs.has(x)).map((x) => id2i.get(x));
  const loc = new Map(mem.map((g, i) => [g, i]));
  const sg = mem.map((gi) => { const m = new Map(); for (const [j, w] of adj[gi]) if (loc.has(j)) m.set(loc.get(j), w); return m; });
  const c = louvain(sg);
  const sub = new Map(); c.forEach((x, i) => { if (!sub.has(x)) sub.set(x, []); sub.get(x).push(ents[mem[i]]); });
  console.log(`\nSUBGROUPS of #${o.c} without hubs ${[...hubs].join(', ')}:`);
  for (const m of [...sub.values()].sort((a, b) => b.length - a.length)) {
    if (m.length < 3) continue;
    m.sort((a, b) => strength(b) - strength(a));
    console.log(`  (${m.length}) ${m.slice(0, 14).map((e) => e.id).join(', ')}`);
  }
}
function subclusters(o) {
  const hubs = new Set(o.core.slice(0, 2));
  const mem = o.members.filter((x) => !hubs.has(x)).map((x) => id2i.get(x));
  const loc = new Map(mem.map((g, i) => [g, i]));
  const sg = mem.map((gi) => { const m = new Map(); for (const [j, w] of adj[gi]) if (loc.has(j)) m.set(loc.get(j), w); return m; });
  const c = louvain(sg);
  const sub = new Map(); c.forEach((x, i) => { if (!sub.has(x)) sub.set(x, []); sub.get(x).push(ents[mem[i]]); });
  return { hubs: [...hubs], subs: [...sub.values()].sort((a, b) => b.length - a.length).map((m) => m.sort((a, b) => strength(b) - strength(a)).map((e) => e.id)) };
}
for (const o of out) if (o.size >= 40) Object.assign(o, subclusters(o));
import fs from 'node:fs';
fs.writeFileSync(`/tmp/clusters-${repo}.json`, JSON.stringify(out, null, 1));
process.exit(0);
