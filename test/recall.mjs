process.env.PORT = '4199';
const { getIndex, REPOS } = await import('../server/server.js');
const { flowIndex } = await import('../server/flow.js');
const idx = await getIndex('mastodon');
const F = flowIndex(idx, REPOS.mastodon);
const byName = new Map();
for (const m of idx.methods.values()) { if (!/^app\//.test(m.file)) continue; byName.set(m.name, [...(byName.get(m.name) || []), m.id]); }
const COMMON = /^(call|perform|new|initialize|create|update|destroy|save|show|index|to_s|each|map|find|where|id|name|valid\?|present\?)$/;
let tot = 0, hit = 0; const miss = [];
let seed = 29; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
for (const m of idx.methods.values()) {
  if (!/^app\//.test(m.file)) continue;
  for (const o of m.ops) {
    if (o.k !== 'CALL' || !o.name || COMMON.test(o.name)) continue;
    const ids = byName.get(o.name);
    if (!ids || ids.length !== 1 || ids[0] === m.id) continue;
    if (o.name.length < 6) continue;
    tot++;
    const ln = o.loc?.[0];
    const es = F.out.get(m.id) || [];
    if (es.some((e) => e.to === ids[0])) hit++; else if (rnd() < 0.05) miss.push(`${m.id} -> ${ids[0]} | ${m.file}:${ln} ${(F.read(m.file)[ln - 1] || '').trim().slice(0, 90)}`);
  }
}
console.log('unique-name calls', tot, 'linked', hit, (100 * hit / tot).toFixed(1) + '%');
console.log(miss.slice(0, 25).join('\n'));
process.exit(0);
