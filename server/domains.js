// Domain grouping: deterministic coupling clusters over the behavioral IR.
// Entities are linked only by what the IR records (calls, spawned jobs, records
// written/read, model callbacks). Hubs are damped by degree and shared base
// classes/mixins are left out as plumbing. Louvain modularity forms groups and
// each large group is split once more. Groups are regions only: no edges are added.
// See docs/RESULTS.md, "Experiment: deterministic domain grouping".

const owner = (mid) => mid && mid.split(/[#.]/)[0];

export function louvain(adj) {
  const n = adj.length;
  const comm = adj.map((_, i) => i);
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

function multilevel(adj) {
  let level = adj.map((_, i) => i), g = adj;
  for (let pass = 0; pass < 4; pass++) {
    const c = louvain(g);
    const ids = [...new Set(c)]; const re = new Map(ids.map((x, i) => [x, i]));
    level = level.map((x) => re.get(c[x]));
    if (ids.length === g.length) break;
    const ng = Array.from({ length: ids.length }, () => new Map());
    g.forEach((m, i) => { for (const [j, w] of m) { const a = re.get(c[i]), b = re.get(c[j]); ng[a].set(b, (ng[a].get(b) || 0) + w); } });
    g = ng;
  }
  return level;
}

const short = (x) => {
  x = x.split('::').pop();
  for (const s of ['Service', 'Worker', 'Controller', 'Concern', 'Presenter', 'Serializer']) if (x.endsWith(s) && x.length > s.length) return x.slice(0, -s.length);
  return x;
};
const plural = (w) => (/[^aeiou]y$/.test(w) ? w.slice(0, -1) + 'ies' : /(s|x|ch|sh)$/.test(w) ? w + 'es' : w + 's');
const words = (w) => w.replace(/([a-z])([A-Z])/g, '$1 $2');

export function computeDomains(idx) {
  const all = idx.data.entities;
  const appShare = all.filter((e) => (e.files[0] || '').startsWith('app/')).length / (all.length || 1);
  const sharers = new Map();
  for (const e of all) for (const a of [e.superclass_id, ...(e.include_ids || [])]) if (a) sharers.set(a, (sharers.get(a) || 0) + 1);
  const plumbing = new Set([...sharers].filter(([, n]) => n >= 8).map(([a]) => a));
  const ents = all.filter((e) => !plumbing.has(e.id) && (appShare < 0.3 || (e.files[0] || '').startsWith('app/')));
  const id2i = new Map(ents.map((e, i) => [e.id, i]));

  const raw = new Map();
  const rel = (a, b, w) => {
    if (a === b || !id2i.has(a) || !id2i.has(b)) return;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    raw.set(key, (raw.get(key) || 0) + w);
  };
  for (const m of idx.data.methods) {
    const a = owner(m.id);
    for (const o of m.ops) {
      if (o.k === 'CALL' && o.target) rel(a, owner(o.target), 1);
      else if (o.k === 'SPAWN' && o.target) rel(a, owner(o.target), 2);
      else if (o.k === 'WRITE' && o.model) rel(a, o.model, 1.5);
      else if (o.k === 'READ' && o.model) rel(a, o.model, 0.5);
    }
  }
  for (const [mdl, cbs] of idx.callbacks) for (const cb of cbs) if (cb.target) rel(mdl, owner(cb.target), 1);
  const deg = new Map();
  for (const k of raw.keys()) for (const x of k.split('|')) deg.set(x, (deg.get(x) || 0) + 1);
  const adj = ents.map(() => new Map());
  for (const [k, c] of raw) {
    const [a, b] = k.split('|');
    const w = Math.log1p(c) / Math.sqrt(deg.get(a) * deg.get(b));
    const i = id2i.get(a), j = id2i.get(b);
    adj[i].set(j, (adj[i].get(j) || 0) + w); adj[j].set(i, (adj[j].get(i) || 0) + w);
  }
  const strength = (i) => [...adj[i].values()].reduce((s, v) => s + v, 0);
  const level = multilevel(adj);
  const groups = new Map();
  level.forEach((c, i) => { if (!groups.has(c)) groups.set(c, []); groups.get(c).push(i); });

  const used = new Set();
  const nameOf = (mem) => { // the most connected model names the group; else the most connected member
    const sorted = [...mem].sort((a, b) => strength(b) - strength(a));
    const models = sorted.filter((i) => ents[i].lane === 'model' && !ents[i].id.includes('::'));
    for (const i of [...models, ...sorted]) {
      const n = ents[i].lane === 'model' ? plural(words(ents[i].id.split('::').pop())) : words(short(ents[i].id));
      if (!used.has(n)) { used.add(n); return n; }
    }
    return words(short(ents[sorted[0]].id));
  };
  const out = {};
  const list = [];
  for (const mem of groups.values()) {
    if (mem.length < 3) continue;
    const name = nameOf(mem);
    let subs = [];
    if (mem.length >= 40) { // split once more without the group's two strongest hubs
      const hubs = new Set([...mem].sort((a, b) => strength(b) - strength(a)).slice(0, 2));
      const rest = mem.filter((i) => !hubs.has(i));
      const loc = new Map(rest.map((g, i) => [g, i]));
      const sg = rest.map((gi) => { const m = new Map(); for (const [j, w] of adj[gi]) if (loc.has(j)) m.set(loc.get(j), w); return m; });
      const c = louvain(sg);
      const sm = new Map(); c.forEach((x, i) => { if (!sm.has(x)) sm.set(x, []); sm.get(x).push(rest[i]); });
      subs = [...sm.values()].filter((s) => s.length >= 3);
    }
    const subOf = new Map();
    for (const s of subs) { const sorted = [...s].sort((a, b) => strength(b) - strength(a)); for (const i of s) subOf.set(i, words(short(ents[sorted[0]].id))); }
    for (const i of mem) out[ents[i].id] = subOf.has(i) ? [name, subOf.get(i)] : [name];
    list.push({ name, size: mem.length, subs: subs.length });
  }
  for (const id of plumbing) out[id] = ['(shared plumbing)'];
  return { groups: list.sort((a, b) => b.size - a.size), of: out };
}
