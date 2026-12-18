// Spatial Software Explorer — server.
// Holds behavioral-IR indexes in memory (one per repo@rev), answers lazy
// neighborhood queries, serves source text, and computes semantic diffs.
import { uiSearch } from './ui.js';
import { columnReaders, columnUses, effects, gaps } from './flow.js';
import { flowNode, upstream, docComment, entries, prSummary } from './flow.js';
import { buildStory, registeredAs } from './story.js';
import { purpose } from './purpose.js';
import { meaning } from './meaning.js';
import { annotate } from './annotate.js';
import { primer } from './primer.js';
import { explain } from './explain.js';
import { inferArgTypes } from './argtypes.js';
import { traceValue } from './trace.js';
import { computeDomains } from './domains.js';
import { entryPoints } from './entry.js';
import { buildPane, relabel, why } from './pane.js';
import { indexerFor } from './indexers.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { semanticDiff } from './diff.js';
import crypto from 'node:crypto';
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WEB = path.join(ROOT, 'web');
const CACHE = path.join(ROOT, '.cache');
fs.mkdirSync(CACHE, { recursive: true });

const LANGS = {}; // repo -> language, when repos.json pins it (otherwise detected)
const FRONTENDS = new Map();
const frontend = (repo) => { if (!FRONTENDS.has(repo)) FRONTENDS.set(repo, indexerFor(REPOS[repo], LANGS[repo])); return FRONTENDS.get(repo); };

// repos: name -> absolute path. Configure with REPOS="name=/path,name2=/path2" or repos.json
function loadRepos() {
  const repos = {};
  const f = path.join(ROOT, 'repos.json');
  if (fs.existsSync(f)) Object.assign(repos, JSON.parse(fs.readFileSync(f, 'utf8')));
  for (const pair of (process.env.REPOS || '').split(',').filter(Boolean)) {
    const [k, v] = pair.split('=');
    repos[k] = path.resolve(v);
  }
  for (const [k, v] of Object.entries(repos)) {
    if (v && typeof v === 'object') { if (v.lang) LANGS[k] = v.lang; repos[k] = path.resolve(ROOT, v.path); } else repos[k] = path.resolve(ROOT, v);
    if (!fs.existsSync(repos[k])) { console.warn(`skipping repo ${k}: ${repos[k]} not found`); delete repos[k]; }
  }
  if (!Object.keys(repos).length) console.warn('no repos found: edit repos.json (see README)');
  return repos;
}
const REPOS = loadRepos();

const indexes = new Map(); // key repo@rev -> Promise<Idx>

async function git(repo, ...args) {
  const { stdout } = await run('git', ['-C', REPOS[repo], ...args], { maxBuffer: 1 << 28 });
  return stdout;
}

async function resolveRev(repo, rev) {
  if (!rev || rev === 'WORKTREE') return 'WORKTREE';
  return (await git(repo, 'rev-parse', rev)).trim();
}

const wtSeen = {};
async function getIndex(repo, rev) {
  if (!REPOS[repo]) Object.assign(REPOS, loadRepos()); // pick up repos cloned after start
  if (!REPOS[repo]) throw new Error(`unknown repo ${repo}: add it to repos.json (paths are relative to ${ROOT})`);
  const sha = await resolveRev(repo, rev);
  const key = `${repo}@${sha}`;
  if (sha === 'WORKTREE' && indexes.has(key)) {
    // files edited outside the app: re-index when the working tree changed (checked at most every 2 s)
    const w = (wtSeen[repo] ||= { at: 0, sig: null });
    if (Date.now() - w.at > 2000) {
      w.at = Date.now();
      const st = await git(repo, 'status', '--porcelain').catch(() => '');
      const sig = hash(st + st.split('\n').map((l) => l.slice(3).trim()).filter(Boolean).map((f) => { try { return fs.statSync(path.join(REPOS[repo], f)).mtimeMs; } catch { return 0; } }).join(','));
      if (w.sig !== null && sig !== w.sig) indexes.delete(key);
      w.sig = sig;
    }
  }
  if (!indexes.has(key)) indexes.set(key, buildIndex(repo, sha).catch((e) => { indexes.delete(key); throw e; }));
  return indexes.get(key);
}

async function buildIndex(repo, sha) {
  const cacheFile = path.join(CACHE, `${repo}-${sha}.json`);
  let raw;
  const fe = frontend(repo);
  const indexer = fe.stamp;
  let wtKey = null;
  if (sha === 'WORKTREE') { // cache the working tree by HEAD + status digest
    const head = (await git(repo, 'rev-parse', 'HEAD').catch(() => 'nohead')).trim();
    const st = await git(repo, 'status', '--porcelain').catch(() => '');
    wtKey = path.join(CACHE, `${repo}-wt-${head.slice(0, 12)}-${hash(st)}.json`);
  }
  const file = wtKey || cacheFile;
  const stale = !fs.existsSync(file) || fs.statSync(file).mtimeMs < fs.statSync(indexer).mtimeMs || (wtKey && /\S/.test(await git(repo, 'status', '--porcelain').catch(() => '')));
  if (!stale) raw = fs.readFileSync(file, 'utf8');
  else {
    const t0 = Date.now();
    ({ stdout: raw } = await fe.run(REPOS[repo], sha !== 'WORKTREE' ? sha : null));
    console.log(`indexed ${repo}@${sha.slice(0, 8)} (${fe.lang}) in ${Date.now() - t0}ms`);
    fs.writeFileSync(file, raw);
  }
  return new Idx(repo, sha, JSON.parse(raw));
}

// ---------------------------------------------------------------- derived index
class Idx {
  constructor(repo, sha, data) {
    this.repo = repo; this.sha = sha; this.data = data;
    this.entities = new Map(data.entities.map((e) => [e.id, e]));
    this.methods = new Map(data.methods.map((m) => [m.id, m]));
    this.argTypes = inferArgTypes(this);
    this.callers = new Map(); // target id -> [{from, op}]
    for (const m of data.methods) {
      for (const o of m.ops) {
        if (o.target) push(this.callers, o.target, { from: m.id, op: o.i, k: o.k });
      }
    }
    // lifecycle: model -> callbacks resolved to method ids (including ancestors/concerns)
    this.callbacks = new Map();
    for (const e of data.entities) {
      const cbs = [];
      for (const a of [e.id, ...this.ancestors(e.id)]) {
        const ae = this.entities.get(a);
        for (const cb of ae.rails.callbacks) {
          const mid = cb.target || this.findMethod(e.id, cb.method, false);
          cbs.push({ ...cb, owner: a, target: mid, declared_in: a });
        }
        for (const v of ae.rails.validations) {
          for (const vm of v.methods || []) cbs.push({ event: 'validate', method: vm, owner: a, target: this.findMethod(e.id, vm, false), file: v.file, line: v.line });
        }
      }
      if (cbs.length) this.callbacks.set(e.id, cbs);
      // callbacks are invoked by the framework when the record is persisted
      for (const cb of cbs) if (cb.target) push(this.callers, cb.target, { from: `${e.id}::lifecycle`, event: cb.event, k: 'CALLBACK' });
    }
    this.searchRows = [];
    for (const e of data.entities) this.searchRows.push({ type: e.kind, id: e.id, name: e.name, lane: e.lane, file: e.files[0], n: e.members.length });
    for (const m of data.methods) this.searchRows.push({ type: 'method', id: m.id, name: m.name, owner: m.owner, file: m.file, line: m.loc[0] });
    for (const f of Object.keys(data.files)) this.searchRows.push({ type: 'file', id: f, name: path.basename(f), file: f });
    for (const t of Object.keys(data.tables)) this.searchRows.push({ type: 'table', id: `table:${t}`, name: t });
  }

  ancestors(id, seen = new Set()) {
    const e = this.entities.get(id);
    if (!e || seen.has(id)) return [];
    seen.add(id);
    const out = [];
    for (const i of e.include_ids || []) { out.push(i); out.push(...this.ancestors(i, seen)); }
    if (e.superclass_id) { out.push(e.superclass_id); out.push(...this.ancestors(e.superclass_id, seen)); }
    return out;
  }

  findMethod(cls, name, singleton) {
    for (const c of [cls, ...this.ancestors(cls)]) {
      const id = `${c}${singleton ? '.' : '#'}${name}`;
      if (this.methods.has(id)) return id;
    }
    return null;
  }

  search(q, limit = 40) {
    q = q.trim().toLowerCase();
    if (!q) return [];
    const scored = [];
    for (const r of this.searchRows) {
      const id = r.id.toLowerCase(), name = r.name.toLowerCase();
      let s = 0;
      if (name === q || id === q) s = 100;
      else if (name.startsWith(q)) s = 60;
      else if (id.endsWith(q)) s = 55;
      else if (name.includes(q)) s = 35;
      else if (id.includes(q)) s = 20;
      else if (fuzzy(name, q)) s = 8;
      if (!s) continue;
      if (r.type === 'class') s += 6;
      if (r.type === 'method') s += 2;
      s -= Math.min(10, r.id.length / 20);
      scored.push([s, r]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    return scored.slice(0, limit).map((x) => x[1]);
  }

  // Cached semantic summary: effects reached through this class's own helpers
  // (self-calls), so a public method's contract tells the truth about what it does
  // without expanding its private implementation. Calls to other classes stop the walk.
  // Effects reached through same-class helpers, folded into the caller's contract.
  // Computed as a full BFS over the helper graph (no partial results are cached
  // mid-traversal), so cycles give complete, order-independent summaries.
  summary(mid) {
    this._sum ||= new Map();
    if (this._sum.has(mid)) return this._sum.get(mid);
    const out = { calls: [], writes: [], spawns: [], external: [], throws: [], emits: [], unknown: 0, helpers: [] };
    const m = this.methods.get(mid);
    if (!m) return out;
    const own = new Set([m.owner, ...this.ancestors(m.owner)]);
    const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
    const helperCalls = (x) => x.ops.filter((o) => o.k === 'CALL' && o.target && own.has(ownerOf(o.target)) && this.methods.has(o.target));
    const seen = new Set([mid]);
    const queue = [];
    for (const o of helperCalls(m)) if (!seen.has(o.target)) { seen.add(o.target); queue.push([o.target, o.target, o.i]); }
    while (queue.length) {
      const [hid, via, viaOp] = queue.shift();
      const h = this.methods.get(hid);
      out.helpers.push(hid);
      const add = (key, x) => out[key].push({ ...slimOp(x), via, viaOp, ...(hid !== via ? { through: hid } : {}) });
      for (const x of h.ops) {
        if (x.k === 'WRITE' && x.state !== 'ivar') add('writes', x);
        else if (x.k === 'SPAWN') add('spawns', x);
        else if (x.k === 'THROW') add('throws', x);
        else if (x.k === 'EMIT') add('emits', x);
        else if (x.k === 'CALL' && x.external) add('external', x);
        else if (x.k === 'CALL' && x.target && !own.has(ownerOf(x.target))) add('calls', x);
        else if (x.unknown) out.unknown++;
      }
      for (const o of helperCalls(h)) if (!seen.has(o.target)) { seen.add(o.target); queue.push([o.target, via, viaOp]); }
    }
    this._sum.set(mid, out);
    return out;
  }

  story(mid) {
    this._story ||= new Map();
    if (!this._story.has(mid)) this._story.set(mid, buildStory(this, mid));
    return this._story.get(mid);
  }

  // Contract view of a method: everything except the op list.
  contract(m) {
    if (!m) return null;
    const ops = m.ops;
    const pick = (ix) => (ix || []).map((i) => ops[i]);
    const e = m.effects || {};
    return {
      id: m.id, owner: m.owner, name: m.name, singleton: m.singleton, visibility: m.visibility, file: m.file, loc: m.loc,
      params: m.params, returns: m.returns, sig: m.sig, lines: m.lines,
      ports: {
        writes: pick(e.writes).map(slimOp), reads: pick(e.reads).map(slimOp), spawns: pick(e.spawns).map(slimOp),
        emits: pick(e.emits).map(slimOp), throws: pick(e.throws).map(slimOp), external: pick(e.external).map(slimOp),
        calls: pick(e.calls).map(slimOp), unknown: (e.unknown || []).length, decides: (e.decides || []).length,
        regions: pick(e.regions).map(slimOp),
      },
      callers: (this.callers.get(m.id) || []).length,
      summary: this.summary(m.id),
      story: this.story(m.id),
      purpose: purpose(this, m.id),
    };
  }

  methodFull(id) {
    const m = this.methods.get(id);
    if (!m) return null;
    const c = this.contract(m);
    c.ops = m.ops;
    c.field_uses = m.field_uses;
    c.callers = this.callers.get(m.id) || [];
    c.registeredAs = registeredAs(this, m.id);
    // lifecycle effects of each persistence write: which callbacks fire
    c.lifecycle = {};
    for (const o of m.ops) {
      if (o.k === 'WRITE' && o.model && o.lifecycle_events?.length) {
        const cbs = (this.callbacks.get(o.model) || []).filter((cb) => o.lifecycle_events.includes(cb.event) || (cb.event === 'validate' && o.sem?.validations));
        c.lifecycle[o.i] = cbs.map((cb) => ({ event: cb.event, method: cb.method, target: cb.target, declared_in: cb.declared_in, if: cb.if, unless: cb.unless, on: cb.on, file: cb.file, line: cb.line }));
      } else if (o.k === 'WRITE' && o.model && o.sem && !o.sem.callbacks) {
        // callback-skipping op: report what *would* have run, so a change from update! → update_all is visible
        const cbs = (this.callbacks.get(o.model) || []);
        c.lifecycle[o.i] = [];
        c.skipped = c.skipped || {};
        c.skipped[o.i] = cbs.map((cb) => ({ event: cb.event, method: cb.method, target: cb.target }));
      }
    }
    return c;
  }

  entity(id) {
    const e = this.entities.get(id);
    if (!e) return null;
    return {
      ...e,
      ancestors: this.ancestors(id),
      callbacks: this.callbacks.get(id) || [],
      memberContracts: e.members.map((mid) => this.contract(this.methods.get(mid))),
      columns: e.table ? this.data.tables[e.table] || [] : [],
    };
  }
}

function slimOp(o) {
  const { i, k, label, target, model, table, attrs, persist, sem, async, payload, exc, event, external, query, assoc, conf, loc, guard, ctx, lifecycle_events, bulk, dirty, scope, region } = o;
  return { i, k, label, target, model, table, attrs, persist, sem, async, payload, exc, event, external, query, assoc, conf, loc, guard, ctx, lifecycle_events, bulk, dirty, scope, region };
}

function push(map, k, v) { if (!map.has(k)) map.set(k, []); map.get(k).push(v); }
function fuzzy(s, q) { let i = 0; for (const ch of s) if (ch === q[i]) i++; return i === q.length; }

// --------------------------------------------------------------------- http
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const q = Object.fromEntries(url.searchParams);
  if (!p.startsWith('/api/')) return serveStatic(p, res);
  const repo = q.repo;
  const rev = q.rev;
  switch (p) {
    case '/api/repos': {
      Object.assign(REPOS, loadRepos());
      const out = [];
      for (const [name, dir] of Object.entries(REPOS)) out.push({ name, dir });
      return json(res, out);
    }
    case '/api/index': {
      const idx = await getIndex(repo, rev);
      const lanes = {};
      for (const e of idx.data.entities) lanes[e.lane] = (lanes[e.lane] || 0) + 1;
      const dirs = {};
      for (const f of Object.keys(idx.data.files)) { const parts = f.split('/'); for (let i = 1; i < parts.length; i++) { const d = parts.slice(0, i).join('/'); dirs[d] = (dirs[d] || 0) + 1; } }
      return json(res, { repo, sha: idx.sha, stats: idx.data.stats, lanes, tables: Object.keys(idx.data.tables).length, dirs });
    }
    case '/api/search': {
      const idx = await getIndex(repo, rev);
      return json(res, idx.search(q.q || ''));
    }
    case '/api/entity': {
      const idx = await getIndex(repo, rev);
      return json(res, idx.entity(q.id));
    }
    case '/api/method': {
      const idx = await getIndex(repo, rev);
      return json(res, idx.methodFull(q.id));
    }
    case '/api/methods': { // batch contracts
      const idx = await getIndex(repo, rev);
      return json(res, (q.ids || '').split(',').filter(Boolean).map((id) => idx.methodFull(id)));
    }
    case '/api/tree': { // every indexed file, for the file tree
      const idx = await getIndex(repo, rev);
      return json(res, { files: Object.keys(idx.data.files).sort() });
    }
    case '/api/file': {
      const idx = await getIndex(repo, rev);
      const ents = idx.data.entities.filter((e) => e.files.includes(q.path)).map((e) => e.id);
      const meths = idx.data.methods.filter((m) => m.file === q.path).map((m) => m.id);
      return json(res, { path: q.path, entities: ents, methods: meths });
    }
    case '/api/table': {
      const idx = await getIndex(repo, rev);
      const t = q.name;
      const models = idx.data.entities.filter((e) => e.table === t).map((e) => e.id);
      const writers = [], readers = [];
      for (const m of idx.data.methods) for (const o of m.ops) {
        if (o.table !== t) continue;
        (o.k === 'WRITE' ? writers : readers).push({ from: m.id, op: o.i, label: o.label, attrs: o.attrs });
      }
      return json(res, { name: t, columns: idx.data.tables[t] || [], models, writers, readers });
    }
    case '/api/entrypoints': {
      const idx = await getIndex(repo, rev);
      return json(res, entryPoints(idx, q.id));
    }
    case '/api/meaning': {
      const idx = await getIndex(repo, rev);
      return json(res, meaning(idx, REPOS[repo], q.id));
    }
    case '/api/primer': {
      const idx = await getIndex(repo, rev);
      return json(res, await primer(idx, repo, REPOS[repo], { generate: q.mode === 'generate' }));
    }
    case '/api/annotate': {
      const idx = await getIndex(repo, rev);
      return json(res, await annotate(idx, repo, REPOS[repo], q.id, { generate: q.mode === 'generate' }));
    }
    case '/api/pane': {
      const idx = await getIndex(repo, rev);
      const pane = buildPane(idx, q.id);
      if (!pane) return json(res, { error: 'unknown method' });
      return json(res, { ...pane, labels: await relabel(idx, repo, REPOS[repo], q.id, { generate: q.mode === 'generate' }) });
    }
    case '/api/flow/node': {
      const idx = await getIndex(repo, rev);
      const node = flowNode(idx, REPOS[repo], q.id);
      if (!node) return json(res, { error: 'unknown method' });
      if (node.column) return json(res, { ...node, doc: `Column on ${node.column.table}${node.column.models.length ? ` (${node.column.models.join(', ')})` : ''}: ${node.column.writers} places write it, ${node.column.readers} read it.` });
      const pane = buildPane(idx, q.id);
      return json(res, { ...node, rows: pane?.rows || [], iface: pane?.iface, doc: docComment(idx, REPOS[repo], q.id) });
    }
    case '/api/flow/entries': {
      const idx = await getIndex(repo, rev);
      const q2 = (q.q || '').toLowerCase().split(/\s+/).filter(Boolean);
      const ents = entries(idx, REPOS[repo]);
      const cols = [];
      if (q2.length) { const F = idx._flow; for (const [t, cs] of F?.columns?.tables || []) for (const c of cs) { const k = `${t}.${c}`; if (q2.every((w) => k.includes(w))) cols.push({ id: `col:${k}`, kind: 'column', text: `${k}` }); } }
      return json(res, [...cols.slice(0, 4), ...ents.filter((e) => q2.every((w) => `${e.text} ${e.id}`.toLowerCase().includes(w))).slice(0, 12)]);
    }
    case '/api/flow/ui': {
      const idx = await getIndex(repo, rev);
      return json(res, uiSearch(REPOS[repo], q.q || '', entries(idx, REPOS[repo])));
    }
    case '/api/flow/pr': {
      const head = await getIndex(repo, q.sha), base = await getIndex(repo, `${q.sha}^`);
      return json(res, prSummary(head, base, REPOS[repo], head.sha));
    }
    case '/api/flow/effects': {
      const idx = await getIndex(repo, rev);
      return json(res, { ...effects(idx, REPOS[repo], q.id), gaps: gaps(idx, REPOS[repo], q.id) });
    }
    case '/api/flow/up': {
      const idx = await getIndex(repo, rev);
      return json(res, q.id.startsWith('col:') ? columnReaders(idx, REPOS[repo], q.id) : upstream(idx, REPOS[repo], q.id));
    }
    case '/api/why': {
      const idx = await getIndex(repo, rev);
      return json(res, await why(idx, repo, REPOS[repo], q.id, q.row, { generate: q.mode !== 'cached', rev: idx.sha }));
    }
    case '/api/explain': {
      const idx = await getIndex(repo, rev);
      return json(res, await explain(idx, repo, REPOS[repo], meaning(idx, REPOS[repo], q.id), { generate: q.mode !== 'cached' }));
    }
    case '/api/domains': {
      const idx = await getIndex(repo, rev);
      idx._domains ||= computeDomains(idx);
      return json(res, idx._domains);
    }
    case '/api/trace': {
      const idx = await getIndex(repo, rev);
      return json(res, traceValue(idx, { method: q.id, param: q.param, field: q.field }));
    }
    case '/api/consumers': {
      // Who consumes field `field` of the value returned by method `id`?
      const idx = await getIndex(repo, rev);
      const out = [];
      for (const c of idx.callers.get(q.id) || []) {
        const m = idx.methods.get(c.from);
        if (!m) continue;
        const op = m.ops[c.op];
        const vars = new Set(op?.defs || []);
        const uses = m.field_uses.filter((u) => vars.has(u.var) && (!q.field || u.field === q.field));
        if (!q.field || uses.length) out.push({ from: c.from, op: c.op, uses });
      }
      return json(res, out);
    }
    case '/api/flow/save': {
      // the editor card: write one file in the working tree, then drop the working-tree
      // index so the next request re-indexes (about 4 s on Mastodon)
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      let body = '';
      for await (const ch of req) { body += ch; if (body.length > 5e6) throw new Error('too large'); }
      const { file, text } = JSON.parse(body);
      const root = path.resolve(REPOS[repo]);
      const abs = path.resolve(root, file);
      if (!abs.startsWith(root + path.sep) || !/\.rb$/.test(abs) || !fs.existsSync(abs)) return json(res, { error: 'can only edit existing .rb files in the repo' });
      fs.writeFileSync(abs, text);
      wtSeen[repo] = { at: Date.now(), sig: null }; // our own write: don't count it as an outside edit
      for (const k of [...indexes.keys()]) if (k === `${repo}@WORKTREE`) indexes.delete(k);
      const t0 = Date.now();
      await getIndex(repo, undefined);
      return json(res, { ok: true, ms: Date.now() - t0 });
    }
    case '/api/source': {
      const sha = await resolveRev(repo, rev);
      let text;
      if (sha === 'WORKTREE') text = fs.readFileSync(path.join(REPOS[repo], q.path), 'utf8');
      else text = await git(repo, 'show', `${sha}:${q.path}`);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(text);
    }
    case '/api/tests': {
      // tests that mention the method name and its class name
      const idx = await getIndex(repo, rev);
      const m = idx.methods.get(q.id);
      const e = idx.entities.get(q.id) || (m && idx.entities.get(m.owner));
      if (!e) return json(res, []);
      const needles = [e.name, m?.name].filter(Boolean);
      const out = [];
      for (const t of idx.data.tests) {
        if (!/(_(spec|test)\.rb|(^|\/)test_[^/]*\.py|_tests?\.py|\.(test|spec)\.[jt]sx?|_test\.go)$/.test(t)) continue;
        let txt;
        try { txt = fs.readFileSync(path.join(REPOS[repo], t), 'utf8'); } catch { continue; }
        if (!txt.includes(needles[0])) continue;
        const lines = txt.split('\n');
        const hits = [];
        lines.forEach((l, i) => { if (needles.every((n) => l.includes(n)) || (m && l.includes(`.${m.name}`)) || (m && l.includes(`#${m.name}`))) hits.push(i + 1); });
        if (hits.length || !m) out.push({ file: t, lines: hits.slice(0, 20) });
      }
      return json(res, out.slice(0, 30));
    }
    case '/api/commits': {
      const log = await git(repo, 'log', '--format=%H%x09%h%x09%s%x09%an%x09%ad', '--date=short', '-n', q.n || '80', q.ref || 'HEAD');
      return json(res, log.trim().split('\n').map((l) => { const [sha, short, subject, author, date] = l.split('\t'); return { sha, short, subject, author, date }; }));
    }
    case '/api/diff': {
      const [a, b] = await Promise.all([getIndex(repo, q.base), getIndex(repo, q.head)]);
      const changedFiles = (await git(repo, 'diff', '--name-only', a.sha, b.sha)).trim().split('\n').filter(Boolean);
      return json(res, semanticDiff(a, b, changedFiles));
    }
    default:
      res.writeHead(404); res.end('not found');
  }
}

function json(res, obj) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
function serveStatic(p, res) {
  if (p === '/') p = '/index.html';
  const f = path.join(WEB, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!f.startsWith(WEB) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(f).pipe(res);
}

export { getIndex, REPOS, Idx };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = +(process.env.PORT || 4173);
  http.createServer((req, res) => handle(req, res).catch((e) => {
    console.error(e);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(e.message || e) }));
  })).listen(port, () => console.log(`Spatial Software Explorer on http://localhost:${port}  repos: ${Object.keys(REPOS).join(', ')}`));
}
