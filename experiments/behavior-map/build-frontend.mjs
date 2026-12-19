// Turns extract-frontend.mjs output into the front-end behavior map: what people do (happenings), client state
// (things: the stores the screens read), and the outside world (server API, live updates, browser storage, address bar).
// Usage: node experiments/behavior-map/build-frontend.mjs /tmp/fbm.json labels.focalboard.json out.json
import fs from 'node:fs';
const [, , inF = '/tmp/fbm.json', labF, outF = '/tmp/fbmap.json'] = process.argv;
const d = JSON.parse(fs.readFileSync(inF, 'utf8'));
const L = labF && fs.existsSync(labF) ? JSON.parse(fs.readFileSync(labF, 'utf8')) : {};
L.happenings ||= {}; L.things ||= {}; L.areas ||= {};
const P = fs.existsSync(new URL(`./profiles/${d.repo}.mjs`, import.meta.url)) ? await import(`./profiles/${d.repo}.mjs`) : {};
const short = (c) => c.split('::').pop();
const words = (s) => s.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').toLowerCase();
const cap = (s) => s.replace(/^./, (c) => c.toUpperCase());
const sing = (s) => (s.endsWith('ies') ? s.slice(0, -3) + 'y' : s.endsWith('s') && !s.endsWith('ss') ? s.slice(0, -1) : s);
const storeName = (id) => d.stores.find((s) => s.id === id)?.name || short(id).replace(/Slice$/, '');

// ---- who starts it, and where on screen
const who = (e) => e.kind === 'event' ? (/ws|socket/i.test(e.source || e.text) ? 'server' : 'browser') : e.ui?.event === 'appear' ? 'opens' : 'you';
const areaOf = (file) => {
  if (P.area) { const a = P.area(file); if (a) return a; }
  const m = /^src\/(components|pages|properties|widgets)\/([^/]+)\//.exec(file || '');
  if (m) return m[2];
  const f = /^src\/(components|pages)\/([^/.]+)\.tsx?$/.exec(file || '');
  return f ? f[2] : 'app';
};
const compName = (id) => d.components[id]?.name || short(id).replace(/^.*[.#]/, '');

// ---- the outside world
const httpOf = (f) => { const m = /^fetch (\w+) (\S+)/.exec(f.name || ''); return m ? { verb: m[1], path: m[2] } : null; };
const resource = (p) => !/^\/api\//.test(p) ? 'address built at run time' : (p.replace(/^\/api\/v\d+/, '').split('/').filter((x) => x && !x.startsWith(':'))[0] || p).replace(/-and-/g, ' and ');

// ---- happenings, one per core
const byCore = new Map();
for (const e of d.entries) { if (!e.weight) continue; if (!byCore.has(e.core)) byCore.set(e.core, []); byCore.get(e.core).push(e); }
const WHO_ORDER = ['you', 'opens', 'server', 'browser'];
let happenings = [];
for (const [core, ents] of byCore) {
  const c = d.cores[core];
  ents.sort((a, b) => WHO_ORDER.indexOf(who(a)) - WHO_ORDER.indexOf(who(b)));
  const steps = new Map();
  const stores = { create: new Set(), update: new Set(), destroy: new Set() };
  const endpoints = new Map();
  let undo = !!c.undo || ents.some((e) => e.undo);
  for (const f of c.fx) {
    if (f.sometimes) { undo = true; continue; }
    let lane, kind, ref = null, label, key;
    const h = f.type === 'http' && httpOf(f);
    if (f.type === 'db') { lane = 'state'; kind = f.op; ref = f.model; stores[f.op].add(f.model); label = `${{ create: 'Adds to', update: 'Updates', destroy: 'Removes from' }[f.op]} ${storeName(f.model)}`; key = `db|${f.op}|${f.model}`; }
    else if (h) { lane = h.verb === 'GET' ? 'ask' : 'tell'; kind = 'server'; ref = `${h.verb} ${h.path}`; label = ref; key = `h|${ref}`; endpoints.set(ref, h); }
    else if (f.type === 'storage') { lane = 'browser'; kind = 'browser'; ref = 'storage'; { const m = /^(?:local|session)Storage\.(setItem|removeItem|clear)\s*(.*)$/.exec(f.name || '') || []; const lit = /^['"`](.+)['"`]$/.exec(m[2] || ''); label = `${m[1] === 'setItem' ? 'Remembers' : 'Forgets'} ${lit ? lit[1] : 'a saved setting'}`; } key = `s|${label}`; }
    else if (f.type === 'navigate') { lane = 'browser'; kind = 'nav'; ref = 'address'; label = `Goes to ${(f.name || '').replace(/^navigate /, '').replace(/^:\w+.*$/, 'another page')}`; key = `n|${label}`; }
    else if (f.type === 'service' && /WebSocket/.test(f.name || '')) { lane = 'tell'; kind = 'server'; ref = 'live'; label = 'Sends over the live connection'; key = 'ws'; }
    else continue;
    if (!steps.has(key)) steps.set(key, { lane, kind, ref, label, n: 0, hops: f.hops, at: f.file ? `${f.file}:${f.line}` : null });
    const s = steps.get(key); s.n++; s.hops = Math.min(s.hops, f.hops);
  }
  const tells = [...endpoints.values()].filter((x) => x.verb !== 'GET');
  const lab = L.happenings[core] || {};
  const first = ents[0];
  happenings.push({
    id: core, name: lab.name || first.text, what: lab.what || null, labeled: !!lab.name, who: who(first), area: areaOf(d.components[first.component]?.file || first.file),
    starts: ents.map((e) => ({ kind: e.kind, text: e.text, who: who(e), at: e.file ? `${e.file}:${e.line}` : null, component: compName(e.component), screens: e.ui?.screens || [] })),
    core: { id: core, at: c.file ? `${c.file}:${c.line}` : null, methods: c.methods },
    steps: [...steps.values()].sort((a, b) => a.hops - b.hops),
    stores: { create: [...stores.create], update: [...stores.update], destroy: [...stores.destroy] },
    endpoints: [...endpoints.keys()], tells: tells.length, undo,
  });
}
// the same action from several buttons in one place (8 filter conditions, one change each): one happening
{
  // a described one keeps its own entry; an undescribed one joins the first entry with the same effects
  const sig = (h) => [h.who, h.area, h.starts[0].component, JSON.stringify(h.stores), h.endpoints.slice().sort().join(), h.steps.map((s) => s.label).sort().join()].join('|');
  const keep = new Map();
  for (const h of happenings.slice().sort((a, b) => b.labeled - a.labeled)) {
    const k = sig(h);
    if (!keep.has(k)) { keep.set(k, h); continue; }
    if (h.labeled) continue;
    const a = keep.get(k);
    a.starts.push(...h.starts); (a.alias ||= []).push(h.id);
    happenings.splice(happenings.indexOf(h), 1);
  }
}
const H = new Map(happenings.map((h) => [h.id, h]));
for (const h of happenings) for (const a of h.alias || []) H.set(a, h);
// a change sent to the server that touches no client state comes back as a live update (inferred: names of the
// endpoint's resource and the live-update event match)
const live = happenings.filter((h) => h.who === 'server');
const liveEvents = (h) => h.starts.map((s) => /'(\w+)'/.exec(s.text)?.[1]).filter(Boolean);
for (const h of happenings) {
  const st = h.stores.create.length + h.stores.update.length + h.stores.destroy.length;
  if (!h.tells || h.who === 'server') continue;
  const cands = new Set();
  for (const ep of h.endpoints.filter((x) => !/^GET /.test(x))) {
    const segs = ep.split(' ')[1].replace(/^\/api\/v\d+/, '').split('/').filter((x) => x && !x.startsWith(':')).flatMap((x) => x.split('-and-')).map(sing);
    for (let i = 0; i < segs.length; i++) { cands.add(segs[i]); if (i) cands.add(segs[i - 1] + cap(segs[i])); }
  }
  h.echo = { quiet: !st, by: live.filter((l) => liveEvents(l).some((ev) => cands.has(ev))).map((l) => l.id) };
}
// risk: what it costs if it goes wrong
for (const h of happenings) {
  const del = h.endpoints.filter((x) => /^DELETE /.test(x));
  const bulk = h.endpoints.filter((x) => /boards-and-blocks|archive\/import|\/blocks$/.test(x) && !/^GET /.test(x));
  h.risk = [];
  if (del.length) h.risk.push({ k: 'deletes', t: `Deletes on the server (${del.map((x) => resource(x.split(' ')[1])).join(', ')})` });
  if (h.tells && !h.undo && h.who === 'you') h.risk.push({ k: 'noundo', t: 'No undo: calls the server directly' });
  if (h.tells && h.undo) h.risk.push({ k: 'undo', t: 'Can be undone' });
  if (h.steps.some((s) => s.kind === 'browser' && /session/i.test(s.label))) h.risk.push({ k: 'auth', t: 'Signs in or out (session in browser storage)' });
  h.score = Math.round((del.length * 3 + h.tells + (h.tells && !h.undo ? 2 : 0) + bulk.length + h.stores.destroy.length * 2 + h.stores.create.length) * 10) / 10;
}

// ---- things: the stores
const things = d.stores.map((s) => {
  const by = { create: [], update: [], destroy: [] };
  for (const h of happenings) for (const op of ['create', 'update', 'destroy']) if (h.stores[op].includes(s.id)) by[op].push(h.id);
  const readers = Object.entries(d.components).filter(([, c]) => c.reads.includes(s.id));
  const lab = L.things[s.id] || {};
  const all = [...new Set([...by.create, ...by.update, ...by.destroy])].map((id) => H.get(id));
  return { id: s.id, name: s.name, what: lab.what || null, kind: lab.kind || 'record', at: s.file ? `${s.file}:${s.line || 1}` : null, fields: s.fields, reducers: s.reducers, by,
    loadedBy: all.filter((h) => h.who === 'opens').map((h) => h.id), liveBy: all.filter((h) => h.who === 'server').map((h) => h.id),
    shownIn: readers.map(([id, c]) => ({ name: c.name, area: areaOf(c.file), at: c.file ? `${c.file}:${c.line}` : null })).sort((a, b) => a.area.localeCompare(b.area) || a.name.localeCompare(b.name)), n: all.length };
}).sort((a, b) => { const o = Object.keys(L.things); const ia = o.indexOf(a.id), ib = o.indexOf(b.id); return (ia < 0) - (ib < 0) || (ia - ib) || b.n - a.n; });

// ---- outside world
const epMap = new Map();
for (const h of happenings) for (const ep of h.endpoints) { if (!epMap.has(ep)) epMap.set(ep, []); epMap.get(ep).push(h.id); }
const eps = [...epMap].map(([ep, by]) => { const [verb, path] = ep.split(' '); return { verb, path, group: resource(path), by }; }).sort((a, b) => (a.group === 'address built at run time') - (b.group === 'address built at run time') || a.group.localeCompare(b.group) || a.path.localeCompare(b.path) || a.verb.localeCompare(b.verb));
const stepUsers = (pred) => happenings.filter((h) => h.steps.some(pred)).map((h) => h.id);
const keys = new Map();
for (const h of happenings) for (const s of h.steps) if (s.ref === 'storage') { if (!keys.has(s.label)) keys.set(s.label, []); keys.get(s.label).push(h.id); }
const world = [
  { id: 'server', name: P.meta?.serverName || 'The server (REST API)', what: P.meta?.serverWhat || 'Every lasting change goes here; the browser keeps only a copy.', endpoints: eps, by: [...new Set(eps.flatMap((e) => e.by))] },
  { id: 'live', name: 'Live updates (websocket)', what: 'An open connection to the server. The server pushes changes made by anyone (you included) and the page applies them to client state.', by: [...live.map((h) => h.id), ...stepUsers((s) => s.ref === 'live')] },
  { id: 'storage', name: 'Browser storage', what: 'localStorage on this computer: survives reloads, never leaves the browser unless code sends it.', keys: [...keys].map(([k, by]) => ({ k, by })), by: [...new Set([...keys.values()].flat())] },
  { id: 'address', name: 'Address bar', what: 'Moving to another page of the app by changing the URL (no reload).', by: stepUsers((s) => s.ref === 'address') },
].filter((w) => w.by.length);

// screens
const screens = d.screens.map((s) => ({ paths: s.paths, component: s.component ? compName(s.component) : s.tag, props: s.props, at: `${s.file}:${s.line}`, name: (L.screens || {})[s.paths[0]] || null }));
const areas = [...new Set(happenings.map((h) => h.area))].map((a) => ({ id: a, name: L.areas[a] || cap(words(a)) })).sort((x, y) => { const o = Object.keys(L.areas); const i = o.indexOf(x.id), j = o.indexOf(y.id); return (i < 0) - (j < 0) || i - j || x.name.localeCompare(y.name); });
const out = {
  repo: d.repo, kind: 'frontend', meta: P.meta || null, sha: process.env.SHA || d.sha || null, overview: L.overview || null,
  counts: { ways: d.entries.length, quiet: d.entries.filter((e) => !e.weight).length, components: Object.keys(d.components).length, stores: d.stores.length, endpoints: eps.length },
  screens, areas, happenings, things, world,
};
fs.writeFileSync(outF, JSON.stringify(out));
console.log(`happenings ${happenings.length} (${WHO_ORDER.map((w) => `${w} ${happenings.filter((h) => h.who === w).length}`).join(', ')}), things ${things.length}, endpoints ${eps.length}, ${(JSON.stringify(out).length / 1024) | 0} KB`);
