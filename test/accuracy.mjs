process.env.PORT = '4199';
const { getIndex, REPOS } = await import('../server/server.js');
const { flowIndex, effects, upstream } = await import('../server/flow.js');
const idx = await getIndex('mastodon');
const R = REPOS.mastodon;
const F = flowIndex(idx, R);
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pick = (a) => a[Math.floor(rnd() * a.length)];
const ms = [...idx.methods.keys()].filter((id) => (F.inn.get(id) || []).length && /app\/(services|models|workers|lib)/.test(idx.methods.get(id).file));
const hopCheck = (a, b) => {
  const es = (F.out.get(a) || []).filter((e) => e.to === b);
  if (!es.length) return { ok: false, why: 'no edge' };
  const e = es[0], m = idx.methods.get(a);
  const L = F.read(m.file);
  const line = (L[e.line - 1] || '').trim();
  const name = b.split(/[#.]/).pop().replace(/[?!=]$/, '');
  const cls = b.split(/[#.]/)[0].split('::').pop();
  let kind;
  if (e.kind === 'implied') kind = /save|create|update|destroy|<<|build|insert|upsert|delete|toggle|increment|touch|find_or|first_or|super/.test(line) ? 'callback' : 'callback?';
  else if (e.kind === 'later') kind = line.includes(cls) || /perform_(async|later|in|at)|deliver_later|push_bulk/.test(line) ? 'job' : 'job?';
  else if (e.conf === 'override') kind = 'override';
  else if (e.conf === 'choice') kind = 'choice';
  else kind = new RegExp(`\\b${name}\\b`).test(line) || (name === 'call' && line.includes(cls)) || (name === 'initialize' && /\.new\b/.test(line)) ? 'name' : 'name?';
  return { ok: !kind.endsWith('?'), kind, line: `${m.file}:${e.line}  ${line.slice(0, 100)}`, conf: e.conf };
};
const out = { up: [], down: [] };
for (let i = 0; out.up.length < 40 && i < 400; i++) {
  const mid = pick(ms);
  const up = upstream(idx, R, mid);
  const strong = up.roots.filter((r) => !r.label.weak && r.label.kind !== 'unknown');
  if (!strong.length) continue;
  const r = pick(strong);
  const path = r.path; // root ... mid
  const hops = [];
  for (let j = 0; j + 1 < path.length; j++) hops.push({ a: path[j], b: path[j + 1], ...hopCheck(path[j], path[j + 1]) });
  out.up.push({ mid, root: r.label.text, kind: r.label.kind, likely: r.likely, hops });
}
for (let i = 0; out.down.length < 40 && i < 400; i++) {
  const mid = pick(ms);
  const fx = effects(idx, R, mid);
  const its = fx.items.filter((x) => x.type !== 'cascade');
  if (!its.length) continue;
  const it = pick(its);
  const p = [...it.path];
  const hops = [];
  for (let j = 0; j + 1 < p.length; j++) hops.push({ a: p[j], b: p[j + 1], ...hopCheck(p[j], p[j + 1]) });
  const m = idx.methods.get(it.via); const L = F.read(m.file);
  out.down.push({ mid, effect: `${it.type} ${it.name || it.model}`, maybe: it.maybe, at: `${m.file}:${it.line}  ${(L[it.line - 1] || '').trim().slice(0, 100)}`, hops });
}
const fs = await import('node:fs');
fs.writeFileSync(process.argv[2] || '/tmp/acc.json', JSON.stringify(out, null, 1));
const sum = (xs) => { const hs = xs.flatMap((x) => x.hops); return { paths: xs.length, hops: hs.length, textOk: hs.filter((h) => h.ok).length, byKind: Object.fromEntries([...new Set(hs.map((h) => h.kind))].map((k) => [k, hs.filter((h) => h.kind === k).length])) }; };
console.log('UP', JSON.stringify(sum(out.up)));
console.log('DOWN', JSON.stringify(sum(out.down)));
process.exit(0);
