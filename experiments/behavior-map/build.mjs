// Turns extract.mjs output into the behavior map's data: happenings, things, outside world.
// Usage: node experiments/behavior-map/build.mjs /tmp/bm.json labels.json out.json
import fs from 'node:fs';
const [, , inF = '/tmp/bm.json', labF, outF = '/tmp/bmap.json'] = process.argv;
const d = JSON.parse(fs.readFileSync(inF, 'utf8'));
const L = labF && fs.existsSync(labF) ? JSON.parse(fs.readFileSync(labF, 'utf8')) : { happenings: {}, things: {} };
const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const short = (c) => c.split('::').pop();
const words = (s) => s.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
const sing = (s) => s.endsWith('ies') ? s.slice(0, -3) + 'y' : s.endsWith('ses') || s.endsWith('xes') ? s.slice(0, -2) : s.endsWith('s') && !s.endsWith('ss') ? s.slice(0, -1) : s;

// ---- who starts it
function audience(e) {
  if (e.kind === 'federation') return 'servers';
  if (e.kind === 'scheduled') return 'schedule';
  if (e.kind === 'cli') return 'operator';
  if (/^(POST|GET|PATCH|PUT|DELETE) \/(admin|api\/v1\/admin|api\/v2\/admin)\b/.test(e.text)) return 'staff';
  if (/\/(activity_pub|inbox)/.test(e.text) || /^Api::Fasp/.test(e.id)) return 'servers';
  return 'people';
}
// ---- a plain name from the route, command or schedule (labels.json overrides)
function autoName(e) {
  if (e.kind === 'federation') return `Another server sends ${e.text.split(' ').pop()}`;
  if (e.kind === 'scheduled') return words(e.text.split(': ').pop()).replace(/^./, (c) => c.toUpperCase()) + ` (${e.text.split(':')[0]})`;
  if (e.kind === 'cli') return e.text;
  const m = /^(\w+) (\S+)/.exec(e.text); if (!m) return e.text;
  const [, verb, p] = m;
  const segs = p.replace(/\(.*\)/, '').split('/').filter((s) => s && !/^(api|v\d|web|admin)$/.test(s));
  const last = segs[segs.length - 1] || '';
  const named = segs.filter((s) => !s.startsWith(':'));
  const res = (x) => sing(words(x || ''));
  let n;
  if (last.startsWith(':')) n = `${{ DELETE: 'Delete', PATCH: 'Edit', PUT: 'Edit', POST: 'Act on', GET: 'View' }[verb]} ${res(named[named.length - 1])}`;
  else if (named.length >= 2 && segs[segs.length - 2]?.startsWith(':')) n = `${words(last).replace(/^./, (c) => c.toUpperCase())} ${res(named[named.length - 2])}`;
  else n = `${{ DELETE: 'Remove', PATCH: 'Edit', PUT: 'Edit', POST: 'Add', GET: 'View' }[verb]} ${res(last)}`;
  return n.replace(/\s+/g, ' ').trim();
}

// ---- the outside world, by rule over effect names and the path that reaches them
const WORLD = [
  { id: 'email', name: 'Email', what: 'Messages sent to people\'s inboxes through the mail server.', test: (f) => f.type === 'mail' },
  { id: 'push', name: 'Push notifications', what: 'Alerts delivered to phones and browsers through their push services.', test: (f, p) => /Web::PushNotificationWorker/.test(f.name || '') || /PushNotificationWorker/.test(p) },
  { id: 'live', name: 'Open browsers and apps', what: 'Live updates over the streaming server to anyone who has a timeline open.', test: (f) => f.type === 'broadcast' },
  { id: 'servers', name: 'Other servers in the fediverse', what: 'Other Mastodon (and ActivityPub) servers: deliveries out, and fetches of their accounts and posts.', test: (f, p) => (f.type === 'job' && /^ActivityPub::.*(Deliver|Distribut)/.test(f.name || '')) || (f.type === 'http' && /ActivityPub|Resolve|FetchRemote|Webfinger|Delivery/i.test(p)) },
  { id: 'webhooks', name: 'Webhooks', what: 'URLs the admin registered to hear about events, called with a signed payload.', test: (f, p) => /Webhook/.test((f.name || '') + p) && (f.type === 'job' || f.type === 'http') },
  { id: 'fasp', name: 'Auxiliary services (FASP)', what: 'Outside providers for search, follow suggestions and trends that this server shares data with.', test: (f, p) => /Fasp/.test((f.name || '') + p) && (f.type === 'job' || f.type === 'http') },
  { id: 'websites', name: 'Other websites', what: 'Ordinary web pages fetched for link previews, embeds, verified profile links and media.', test: (f, p) => f.type === 'http' && /LinkCrawl|LinkCard|OEmbed|Verif|Redownload|Media|Remotable|Translat|Software/i.test(p) },
  { id: 'search', name: 'Search index', what: 'The Elasticsearch index that full-text search reads.', test: (f) => f.type === 'search' },
  { id: 'files', name: 'File storage', what: 'Disk or S3 where avatars, media and backups are kept.', test: (f) => f.type === 'file' },
  { id: 'http', name: 'Other web requests', what: 'HTTP calls the indexer could not place in one of the groups above.', test: (f) => f.type === 'http' },
];
// A repo can bring its own profile (profiles/<repo>.mjs): who starts things, the outside world, page wording.
// Without one, the Mastodon rules above apply.
const P = fs.existsSync(new URL(`./profiles/${d.repo}.mjs`, import.meta.url)) ? await import(`./profiles/${d.repo}.mjs`) : {};
if (P.WORLD) WORLD.splice(0, WORLD.length, ...P.WORLD);
const whoStarts = P.audience || audience;
const nameOf = P.autoName ? (e) => P.autoName(e, autoName) : autoName;
const worldOf = (f) => { const p = (f.path || []).join(' '); return WORLD.find((w) => w.test(f, p))?.id || null; };
// Work nearly every way in does (auth bookkeeping on each request) is background, said once, not on every happening.
const bgKey = (f) => `${f.type}|${f.model || f.name}|${f.op || ''}|${f.via}`;
const background = new Map();
{
  const cnt = new Map(), all = Object.values(d.cores);
  for (const c of all) for (const k of new Set(c.fx.map(bgKey))) cnt.set(k, (cnt.get(k) || 0) + 1);
  for (const c of all) for (const f of c.fx) { const k = bgKey(f); if (cnt.get(k) > 0.5 * all.length && !background.has(k)) background.set(k, { type: f.type, model: f.model, op: f.op, name: f.name, via: f.via, at: f.file ? `${f.file}:${f.line}` : null, share: Math.round((100 * cnt.get(k)) / all.length) }); }
}

// ---- happenings
const idxAt = (id) => id;
const byCore = new Map();
for (const e of d.entries) { if (!e.weight) continue; if (!byCore.has(e.core)) byCore.set(e.core, []); byCore.get(e.core).push(e); }
// Another happening's work, reached from this one, is shown as "can lead to" it, not inlined.
const CORES = new Set(byCore.keys());
const AUD_ORDER = P.AUD_ORDER || ['people', 'staff', 'servers', 'schedule', 'operator'];
const happenings = [];
for (const [core, ents] of byCore) {
  const c = d.cores[core];
  ents.sort((a, b) => AUD_ORDER.indexOf(whoStarts(a)) - AUD_ORDER.indexOf(whoStarts(b)));
  const aud = whoStarts(ents[0]);
  const leads = new Map();
  const fx = c.fx.filter((f) => {
    if (f.type === 'cache' || f.type === 'redis' || background.has(bgKey(f))) return false;
    const i = f.path.slice(1).findIndex((p) => CORES.has(p) && p !== core);
    if (i < 0) return true;
    const to = f.path[i + 1];
    if (!leads.has(to)) leads.set(to, { later: f.later, at: idxAt(f.path[i]) });
    return false;
  });
  const steps = new Map();
  const things = { create: new Set(), update: new Set(), destroy: new Set() };
  const world = new Map();
  let escapes = 0;
  for (const f of fx) {
    const w = worldOf(f);
    let key, label, kind, ref = null;
    if (f.type === 'db') { things[f.op].add(f.model); kind = f.op; ref = f.model; label = `${{ create: 'Creates', update: 'Changes', destroy: 'Deletes' }[f.op]} ${short(f.model)}`; key = `db|${f.op}|${f.model}`; }
    else if (w) { kind = 'world'; ref = w; label = WORLD.find((x) => x.id === w).name; key = `w|${w}`; if (!world.has(w)) world.set(w, { later: f.later }); else if (!f.later) world.get(w).later = false; }
    else if (f.type === 'job') { kind = 'job'; label = `Queues ${short(f.name).replace(/Worker$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}`; key = `j|${f.name}`; }
    else continue;
    if (f.escapes) escapes++;
    const lane = f.later || (kind === 'world' && f.type === 'job') ? 'later' : 'now'; // a queued delivery reaches the world later
    const k = `${lane}|${key}`;
    if (!steps.has(k)) steps.set(k, { lane, kind, ref, label, n: 0, hops: f.hops, at: f.file ? `${f.file}:${f.line}` : null, via: f.via, why: f.why, cols: [], escapes: false });
    const s = steps.get(k); for (const c of f.cols || []) if (!s.cols.includes(c)) s.cols.push(c); s.n++; s.hops = Math.min(s.hops, f.hops); if (f.escapes) s.escapes = true;
  }
  const destroyed = [...things.destroy];
  const casc = (c.cascades || []).filter((x) => things.destroy.has(x.model)).reduce((n, x) => n + JSON.stringify(x.chain).split('"model"').length - 1, 0);
  const risk = [];
  if (destroyed.length) risk.push({ k: 'deletes', t: `Deletes ${destroyed.length === 1 ? short(destroyed[0]) : destroyed.length + ' kinds of record'}${casc ? `, and up to ${casc} more through cascades` : ''}` });
  for (const [w, t] of Object.entries(P.RISKY_WORLD || { email: 'Sends email', servers: 'Tells other servers (can\'t be taken back)', webhooks: 'Calls admin webhooks', push: 'Sends push notifications' })) if (world.has(w)) risk.push({ k: 'out', t });
  if (escapes) risk.push({ k: 'tx', t: `${escapes} outside effect${escapes > 1 ? 's' : ''} fire inside a database transaction` });
  const score = destroyed.length * 3 + Math.min(casc, 30) / 3 + (world.has('servers') ? 3 : 0) + (world.has('email') ? 2 : 0) + escapes * 2 + things.create.size + Math.min(5, c.methods / 60);
  const lab = L.happenings[core] || {};
  happenings.push({
    id: core, name: lab.name || nameOf(ents[0]), what: lab.what || null, aud,
    starts: ents.map((e) => ({ kind: e.kind, text: e.text, aud: whoStarts(e), at: e.file ? `${e.file}:${e.line}` : null })),
    core: { id: core, at: c.file ? `${c.file}:${c.line}` : null, methods: c.methods },
    steps: [...steps.values()].sort((a, b) => (a.lane === 'later') - (b.lane === 'later') || a.hops - b.hops).map(({ via, ...x }) => (L.stepWhy?.[`${core}|${x.label}`] ? { ...x, because: L.stepWhy[`${core}|${x.label}`] } : x)),
    things: { create: [...things.create], update: [...things.update], destroy: destroyed },
    deep: L.deep?.[core] || null, ex: L.examples?.[core] || null,
    world: [...world.keys()], risk, leads: [...leads].map(([id, v]) => ({ id, ...v })), score: Math.round(score * 10) / 10,
  });
}
// the same action from two screens (web admin and API, v1 and v2): one happening, two ways in
{
  const sig = (h) => [h.name.replace(/\s*\(.*\)$/, ''), h.aud, JSON.stringify(h.things), h.world.slice().sort().join()].join('|');
  const keep = new Map();
  for (const h of happenings.slice()) {
    const k = sig(h);
    if (!keep.has(k)) { keep.set(k, h); continue; }
    const a = keep.get(k);
    const [win, lose] = L.happenings[h.id] && !L.happenings[a.id] ? [h, a] : [a, h];
    win.starts.push(...lose.starts); (win.alias ||= []).push(lose.id, ...(lose.alias || []));
    win.leads = [...new Map([...win.leads, ...lose.leads].map((x) => [x.id, x])).values()];
    happenings.splice(happenings.indexOf(lose), 1);
    keep.set(k, win);
  }
  const alias = new Map(); for (const h of happenings) for (const a of h.alias || []) alias.set(a, h.id);
  for (const h of happenings) h.leads = [...new Map(h.leads.map((x) => [alias.get(x.id) || x.id, { ...x, id: alias.get(x.id) || x.id }])).values()].filter((x) => x.id !== h.id);
}
// one name per happening: when two land on the same auto name, add who starts it
const seen = new Map(); for (const h of happenings) seen.set(h.name, (seen.get(h.name) || 0) + 1);
for (const h of happenings) if (seen.get(h.name) > 1 && !L.happenings[h.id]?.name) h.name += h.starts[0].kind === 'http' ? ` (${h.starts[0].text.split(' ')[1].replace(/\/:\w+/g, '').split('/').filter(Boolean).slice(0, 3).join('/')})` : '';

// ---- things
const tmap = new Map();
for (const h of happenings) for (const op of ['create', 'update', 'destroy']) for (const m of h.things[op]) {
  if (!tmap.has(m)) tmap.set(m, { create: [], update: [], destroy: [] });
  tmap.get(m)[op].push(h.id);
}
const models = new Map(d.models.map((m) => [m.id, m]));
const things = [...tmap].map(([id, by]) => {
  const m = models.get(id) || {};
  const lab = L.things[id] || {};
  const world = new Set(); for (const op of ['create', 'update', 'destroy']) for (const h of by[op]) for (const w of happenings.find((x) => x.id === h).world) world.add(w);
  return { id, name: short(id), what: lab.what || null, example: lab.example || null, ex: L.thingExamples?.[id] || null, at: m.file ? (m.line && m.file !== m.id ? `${m.file}:${m.line}` : m.file) : null, table: m.table, cols: (m.cols || []).filter((c) => !/^(id|created_at|updated_at)$/.test(c) && /^\w+$/.test(c)), assocs: m.assocs || [], by, world: [...world], n: new Set([...by.create, ...by.update, ...by.destroy]).size };
}).sort((a, b) => { const o = Object.keys(L.things); const ia = o.indexOf(a.id), ib = o.indexOf(b.id); return (ia < 0) - (ib < 0) || (ia - ib) || b.n - a.n; }); // described things in the labels' order, then by reach

// ---- world
for (const h of happenings) for (const l of h.leads) { const t = happenings.find((x) => x.id === l.id); (t.from ||= []).push(h.id); }
const world = WORLD.map((w) => ({ id: w.id, name: w.name, what: w.what, detail: L.worldDetail?.[w.id] || null, by: happenings.filter((h) => h.world.includes(w.id)).map((h) => h.id) })).filter((w) => w.by.length);

// a happening whose only work was background is read-only after all
for (let i = happenings.length - 1; i >= 0; i--) if (!happenings[i].steps.length && !happenings[i].leads.length) happenings.splice(i, 1);
for (const h of happenings) h.from = (h.from || []).filter((id) => happenings.some((x) => x.id === id));
const live = new Set(happenings.flatMap((h) => [h.id, ...(h.alias || [])]));
for (const t of things) for (const op of ['create', 'update', 'destroy']) t.by[op] = t.by[op].filter((id) => live.has(id));
for (const w of world) w.by = w.by.filter((id) => live.has(id));
const meta = P.meta || null;
// ---- app overview: how it runs (ops.mjs facts) and where data is stored
const ops = process.env.OPS && fs.existsSync(process.env.OPS) ? JSON.parse(fs.readFileSync(process.env.OPS, 'utf8')) : null;
const happeningOf = (id) => happenings.find((h) => h.id === id || (h.alias || []).includes(id));
const stores = (P.STORES || []).map((st) => {
  const by = new Set(), tables = [];
  if (st.models) { for (const t of things) { tables.push({ name: t.table || t.name, thing: t.id }); for (const op of ['create', 'update', 'destroy']) t.by[op].forEach((x) => by.add(x)); } }
  if (st.sql) for (const x of (ops?.stores || []).filter((x) => x.kind === 'sql' && x.dir === st.sql)) tables.push(...x.tables.filter((t) => !/_mv$/.test(t)).map((t) => ({ name: t, at: x.file })));
  if (st.topics) tables.push(...(ops?.topics || []).map((t) => ({ name: t.name, at: t.at })));
  if (st.world) (world.find((w) => w.id === st.world)?.by || []).forEach((x) => by.add(x));
  if (st.fx) for (const [core, c] of Object.entries(d.cores)) if (c.fx.some((f) => f.type === st.fx && !background.has(bgKey(f)))) { const h = happeningOf(core); if (h) by.add(h.id); }
  const bg = [...background.values()].some((b) => b.type === st.fx);
  return { id: st.id, name: st.name, role: st.role, what: st.what, kind: st.topics ? 'topics' : 'tables', tables, by: [...by], everyRequest: bg,
    settings: (ops?.settings || []).filter((x) => st.env?.test(x.name)).map((x) => ({ name: x.name, at: x.at[0], documented: x.documented })) };
});
const overview = P.OVERVIEW ? { ...P.OVERVIEW, start: P.OVERVIEW.start.map((x) => ({ ...x, id: happeningOf(x.id)?.id })).filter((x) => x.id) } : null;
const running = ops ? { groups: ops.groups, settings: ops.settings, dockerfiles: ops.dockerfiles, compose: ops.compose, workflows: ops.workflows, platforms: ops.platforms, build: ops.build, monitoring: ops.monitoring } : null;
// source lines behind every step and call along its path, so a page can show the code without the repo
const SRC_DIR = process.env.SRC_DIR, src = {};
if (SRC_DIR) for (const h of happenings) for (const st of h.steps) for (const at of [st.at, ...(st.why || []).map((x) => x.at)]) {
  if (!at || src[at]) continue; const [f, l] = at.split(':'); const ln = +l; if (!ln) continue;
  try { const L = fs.readFileSync(`${SRC_DIR}/${f}`, 'utf8').split('\n'); const a = Math.max(1, ln - 2); src[at] = [a, L.slice(a - 1, ln + 2)]; } catch { /* file gone */ }
}
// whole files for the page's code viewer (every file a step or its call path passes through)
if (SRC_DIR && process.env.SRC_OUT) {
  const files = new Set(); for (const h of happenings) { if (h.core.at) files.add(h.core.at.split(':')[0]); for (const st of h.steps) for (const at of [st.at, ...(st.why || []).map((x) => x.at)]) if (at) files.add(at.split(':')[0]); }
  const all = {}; for (const f of files) { try { all[f] = fs.readFileSync(`${SRC_DIR}/${f}`, 'utf8'); } catch { /* gone */ } }
  fs.writeFileSync(process.env.SRC_OUT, JSON.stringify(all));
}
const usedM = new Set(happenings.flatMap((h) => h.steps.flatMap((st) => (st.why || []).map((x) => x.in))));
const methods = Object.fromEntries(Object.entries(d.methods || {}).filter(([id]) => usedM.has(id)));
const out = { methods, src, repo: d.repo, meta, background: [...background.values()], sha: process.env.SHA || null, counts: { entries: d.entries.length, readOnly: d.entries.length - happenings.reduce((n, h) => n + h.starts.length, 0), models: d.models.length }, happenings, things, world, stores, overview, running };
fs.writeFileSync(outF, JSON.stringify(out));
console.log(`happenings ${happenings.length}, things ${things.length}, world ${world.length}, ${(JSON.stringify(out).length / 1024) | 0} KB`);
