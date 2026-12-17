// Flow: what runs because of a method (downstream) and how the app gets to it (upstream).
//
// Downstream means all of the app's own code that runs because of a line, in three kinds:
//   call     a direct call, like go to definition (receivers typed where the IR left them open)
//   implied  code the framework runs for you: callbacks and validations when a record is
//            saved, anchored to the exact line that saves it; framework code in between is hidden
//   later    work handed to a background job or a mailer (perform_async, deliver_later)
// plus effect leaves: HTTP, Redis, email.
// Upstream walks callers back to the ROOTS: HTTP routes, command line, rake tasks,
// incoming federation activities, scheduled jobs. Never "13 callers": how you get here.
//
// Everything is deterministic and comes from the IR plus a few Rails conventions read from
// source (validators, concern macros, rake tasks). What cannot be resolved stays visible
// as an unknown with its source line.

import fs from 'node:fs';
import path from 'node:path';

const camel = (s) => s.replace(/(^|_)(\w)/g, (_, __, c) => c.toUpperCase());
const singular = (s) => (s.endsWith('ies') ? s.slice(0, -3) + 'y' : s.endsWith('ses') ? s.slice(0, -2) : s.endsWith('s') && !s.endsWith('ss') ? s.slice(0, -1) : s);
const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const nameOf = (t) => t.slice(ownerOf(t).length + 1);

const QUERY = new Set(['where', 'create_with', 'includes', 'preload', 'eager_load', 'joins', 'left_joins', 'order', 'reorder', 'unscoped', 'kept', 'active', 'limit', 'offset', 'distinct', 'select', 'not', 'recent', 'reverse_order', 'merge', 'rewhere', 'none', 'all', 'with_list_account']);
const ONE = new Set(['find', 'find_by', 'find_by!', 'first', 'first!', 'last', 'last!', 'take', 'take!', 'sole', 'new', 'build', 'create', 'create!', 'find_or_create_by', 'find_or_create_by!', 'find_or_initialize_by', 'first_or_initialize', 'first_or_create', 'first_or_create!', 'create_or_find_by', 'create_or_find_by!', 'find_sole_by']);
const BUILTIN_VALIDATORS = new Set(['presence', 'uniqueness', 'length', 'format', 'inclusion', 'exclusion', 'numericality', 'allow_nil', 'allow_blank', 'if', 'unless', 'on', 'scope', 'message', 'acceptance', 'confirmation', 'comparison', 'absence', 'strict', 'case_sensitive', 'maximum', 'minimum', 'in', 'within', 'is', 'with', 'without']);
// Order in which Rails runs a save's callbacks
const PHASES = ['before_validation', 'validate', 'after_validation', 'before_save', 'around_save', 'before_create', 'before_update', 'around_create', 'around_update', 'after_create', 'after_update', 'after_save', 'after_commit', 'after_rollback'];

export function flowIndex(idx, repoRoot) {
  if (idx._flow) return idx._flow;
  const t0 = Date.now();
  const src = new Map();
  const read = (f) => { if (!src.has(f)) { try { src.set(f, fs.readFileSync(path.join(repoRoot, f), 'utf8').split('\n')); } catch { src.set(f, []); } } return src.get(f); };

  const models = new Set([...idx.entities.values()].filter((e) => e.ar || e.table).map((e) => e.id));
  const isClass = (id) => idx.entities.has(id);
  // association lookup on a type and its ancestors (concerns included)
  const assocCache = new Map();
  const assocOf = (type, name) => {
    const k = `${type}|${name}`;
    if (assocCache.has(k)) return assocCache.get(k);
    let r = null;
    for (const a of [type, ...idx.ancestors(type)]) {
      const e = idx.entities.get(a);
      const as = (e?.rails?.associations || []).find((x) => x.name === name);
      if (as && !as.polymorphic) {
        const many = /many/.test(as.kind);
        const t = as.class_name || camel(many ? singular(as.name) : as.name);
        const tt = isClass(t) ? t : isClass(t.replace(/^::/, '')) ? t.replace(/^::/, '') : null;
        if (tt) r = { type: tt, many };
        break;
      }
    }
    assocCache.set(k, r);
    return r;
  };
  // hosts of a concern: classes that include it (so `self` in a concern is one of them)
  const hosts = new Map();
  for (const e of idx.entities.values()) for (const a of idx.ancestors(e.id)) {
    if (!hosts.has(a)) hosts.set(a, []);
    hosts.get(a).push(e.id);
  }
  // a variable's type from its name: source_account -> Account, follow_request -> FollowRequest
  const byName = (v) => {
    const parts = v.replace(/^@+/, '').replace(/[?!]$/, '').split('_');
    for (let i = 0; i < parts.length; i++) {
      const c = camel(parts.slice(i).join('_'));
      if (models.has(c)) return { type: c, conf: 'name' };
      if (i === 0 && isClass(c) && idx.entities.get(c).kind === 'class') return { type: c, conf: 'name' };
    }
    return null;
  };
  // what a method returns, when its return expression names a type (Request.new(...).tap {...})
  const retCache = new Map();
  const retType = (mid) => {
    if (retCache.has(mid)) return retCache.get(mid);
    retCache.set(mid, null);
    const m = idx.methods.get(mid);
    if (!m) return null;
    const rets = m.ops.filter((o) => o.k === 'RETURN');
    let t = null;
    for (const r of rets) { const x = typeOfExpr(r.expr || r.label, paramEnv(m), m); if (x && !x.many) { if (t && t.type !== x.type) { t = null; break; } t = x; } }
    retCache.set(mid, t);
    return t;
  };

  // split `a.b(x, y).c` into ['a', 'b', 'c'] (names only; arguments dropped; tolerates truncation)
  const chain = (expr) => {
    const out = [];
    let depth = 0, cur = '';
    for (const ch of expr.replace(/\s+\./g, '.')) {
      if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
      if (ch === ')' || ch === ']' || ch === '}') { depth--; continue; }
      if (depth > 0) continue;
      if (ch === '.') { out.push(cur.trim()); cur = ''; continue; }
      if (ch === '&') continue;
      cur += ch;
    }
    out.push(cur.trim());
    return out.filter(Boolean).map((s) => s.replace(/\s.*$/, ''));
  };

  // per-class ivar types, built lazily
  const ivarTypes = new Map();
  const classIvars = (cls) => {
    if (ivarTypes.has(cls)) return ivarTypes.get(cls);
    const map = new Map();
    ivarTypes.set(cls, map);
    for (const mm of idx.methods.values()) {
      if (mm.owner !== cls) continue;
      const env = paramEnv(mm);
      for (const o of mm.ops) {
        const a = o.k === 'WRITE' && o.state === 'ivar' && /^(@\w+)\s*(?:\|\|)?=\s*(.+)$/.exec(o.expr || '');
        if (!a || map.has(a[1])) continue;
        const t = typeOfExpr(a[2], env, mm);
        if (t) map.set(a[1], t);
      }
    }
    return map;
  };
  const paramEnv = (m) => {
    const env = new Map();
    for (const p of m.params || []) {
      if (p.type && isClass(p.type)) env.set(p.name, { type: p.type, conf: 'callers' });
      else { const t = byName(p.name); if (t) env.set(p.name, t); }
    }
    return env;
  };

  function typeOfExpr(expr, env, m) {
    const parts = chain(expr || '');
    if (!parts.length) return null;
    let cur = null, conf = 'exact';
    const head = parts[0];
    let i = 1;
    if (/^[A-Z][\w:]*$/.test(head)) {
      const cls = isClass(head) ? head : null;
      if (!cls) return null;
      const nx = parts[1];
      if (nx && (ONE.has(nx) || nx === 'new')) { cur = { type: cls, many: false }; i = 2; }
      else if (nx && QUERY.has(nx) && models.has(cls)) { cur = { type: cls, many: true }; i = 2; }
      else return null;
    } else if (head === 'self') cur = { type: m.owner, many: false };
    else if (env.has(head)) { const t = env.get(head); cur = { type: t.type, many: !!t.many }; conf = t.conf || conf; }
    else if (head.startsWith('@')) {
      const t = classIvars(m.owner).get(head) || byName(head);
      if (!t) return null;
      cur = { type: t.type, many: !!t.many }; conf = t.conf || conf;
    } else {
      // bare name: an association on self (or on a concern's host), else a variable named like a model
      const self = [m.owner, ...(hosts.get(m.owner) || [])];
      let a = null;
      for (const s of self) { a = assocOf(s, head); if (a) break; }
      const own = !a && idx.findMethod(m.owner, head, m.singleton);
      const rt = own && own !== m.id ? retType(own) : null;
      if (a) cur = { ...a };
      else if (rt) { cur = { type: rt.type, many: false }; conf = rt.conf || conf; }
      else { const t = byName(head); if (!t) return null; cur = { type: t.type, many: false }; conf = 'name'; }
    }
    for (; i < parts.length; i++) {
      const n = parts[i];
      if (cur.many) {
        if (QUERY.has(n)) continue;
        if (ONE.has(n)) { cur = { type: cur.type, many: false }; continue; }
        return null;
      }
      const a = assocOf(cur.type, n);
      if (a) { cur = { ...a }; continue; }
      if (n === 'reload' || n === 'tap' || n === 'itself') continue;
      const mm = idx.findMethod(cur.type, n, false);
      const rt = mm ? retType(mm) : null;
      if (rt) { cur = { type: rt.type, many: false }; continue; }
      return null;
    }
    return { ...cur, conf };
  }

  // ---- validators and concern macros, read from source --------------------------
  const validatorEdges = new Map(); // model -> [{target, file, line, label, on}]
  const macroCallbacks = new Map(); // model -> [{event, file, line, label, macro}]
  const macroDefs = new Map(); // macro name -> {owner, file, line, callbacks:[{event,line}]}
  for (const e of idx.entities.values()) {
    if (e.kind !== 'module') continue;
    for (const f of e.files || []) {
      const L = read(f);
      let inCM = -1;
      for (let i = 0; i < L.length; i++) {
        const ln = L[i];
        if (/^\s*class_methods do\b/.test(ln)) { inCM = ln.search(/\S/); continue; }
        if (inCM >= 0 && new RegExp(`^\\s{${inCM}}end\\b`).test(ln)) { inCM = -1; continue; }
        const d = inCM >= 0 && /^(\s*)def (\w+)/.exec(ln);
        if (!d) continue;
        const ind = d[1].length, cbs = [];
        for (let j = i + 1; j < L.length && !new RegExp(`^\\s{${ind}}end\\b`).test(L[j]); j++) {
          const c = /^\s*((?:before|after|around)_\w+)\b/.exec(L[j]);
          if (c) cbs.push({ event: c[1], line: j + 1 });
        }
        if (cbs.length) macroDefs.set(d[2], { owner: e.id, file: f, line: i + 1, callbacks: cbs });
      }
    }
  }
  const validatorTarget = (cls) => (isClass(cls) ? idx.findMethod(cls, 'validate_each', false) || idx.findMethod(cls, 'validate', false) : null);
  for (const id of models) {
    const vs = [], ms = [];
    for (const a of [id, ...idx.ancestors(id)]) {
      const e = idx.entities.get(a);
      for (const v of e?.rails?.validations || []) {
        for (const key of (v.args || '').matchAll(/(\w+):/g)) {
          if (BUILTIN_VALIDATORS.has(key[1])) continue;
          const cls = camel(key[1]) + 'Validator';
          const t = validatorTarget(cls);
          if (t) vs.push({ target: t, file: v.file, line: v.line, label: `validates ${v.args.split(',')[0]} with ${cls}` });
        }
      }
      for (const f of e?.files || []) {
        read(f).forEach((ln, i) => {
          const w = /^\s*validates_with\s+([\w:]+)(.*)$/.exec(ln);
          if (w) { const t = validatorTarget(w[1]); if (t) vs.push({ target: t, file: f, line: i + 1, label: `validates_with ${w[1]}`, on: /on:\s*:(\w+)/.exec(w[2])?.[1], cond: /(if|unless):\s*:?(\w+)/.exec(w[2])?.slice(1).join(' ') }); }
          const mc = /^\s{2}(\w+)\s+\w+:/.exec(ln);
          if (mc && macroDefs.has(mc[1])) {
            const md = macroDefs.get(mc[1]);
            for (const cb of md.callbacks) ms.push({ event: cb.event, file: md.file, line: cb.line, macro: mc[1], declFile: f, declLine: i + 1, owner: md.owner });
          }
        });
      }
    }
    if (vs.length) validatorEdges.set(id, vs);
    if (ms.length) macroCallbacks.set(id, ms);
  }

  // which callbacks fire for a persistence op, in Rails order
  const phasesFor = (o) => {
    const p = o.persist || '';
    const ev = new Set(['validation', 'save']);
    if (/create|insert|new/.test(p) || o.sem?.constructs) ev.add('create');
    else if (/destroy/.test(p)) { ev.clear(); ev.add('destroy'); }
    else ev.add('update');
    if (o.sem && o.sem.validations === false) ev.delete('validation');
    return ev;
  };
  const fires = (event, on, ev) => {
    if (/destroy/.test(event)) return ev.has('destroy');
    if (/validat/.test(event)) return ev.has('validation') && (!on || ev.has(on.replace(/^:/, '')));
    if (/create/.test(event)) return ev.has('create');
    if (/update/.test(event)) return ev.has('update');
    if (/save/.test(event)) return ev.has('save');
    if (/commit|rollback/.test(event)) return !ev.has('destroy') || !on || /destroy/.test(on);
    return false;
  };
  const order = (e) => { const i = PHASES.findIndex((p) => e.startsWith(p) || (p === 'validate' && e === 'validate')); return i < 0 ? 99 : i; };
  const impliedFor = (model, o) => {
    if (o.sem && o.sem.callbacks === false) return [];
    const ev = phasesFor(o);
    const out = [];
    for (const cb of idx.callbacks.get(model) || []) {
      if (!fires(cb.event, cb.on, ev)) continue;
      out.push({ to: cb.target, event: cb.event, file: cb.file, line: cb.line, label: cb.method, cond: cb.if ? `if ${cb.if}` : cb.unless ? `unless ${cb.unless}` : null, unknown: !cb.target });
    }
    for (const v of validatorEdges.get(model) || []) if (ev.has('validation') && (!v.on || ev.has(v.on))) out.push({ to: v.target, event: 'validate', file: v.file, line: v.line, label: v.label, cond: v.cond });
    for (const mc of macroCallbacks.get(model) || []) if (fires(mc.event, null, ev)) out.push({ to: null, block: { file: mc.file, line: mc.line, owner: mc.owner }, event: mc.event, file: mc.declFile, line: mc.declLine, label: `${mc.event} block from \`${mc.macro}\` (${mc.owner})` });
    return out.sort((a, b) => order(a.event) - order(b.event));
  };

  // ---- resolve every method's outgoing edges ------------------------------------
  const out = new Map(), inn = new Map();
  const addIn = (to, e) => { if (!inn.has(to)) inn.set(to, []); inn.get(to).push(e); };
  let resolved = 0, unresolved = 0;
  const fxOf = (o) => {
    if (o.external) return /HTTP|Net::HTTP|Faraday|Excon|Typhoeus/.test(o.external) ? 'http' : /Redis/.test(o.external) ? 'redis' : null;
    if (/^(redis|with_redis)\b/.test(o.recv || '') || o.name === 'with_redis') return 'redis';
    if (o.mail || /Mailer\b/.test(o.recv || '') && /deliver/.test(o.label)) return 'mail';
    return null;
  };
  for (const m of idx.methods.values()) {
    const env = paramEnv(m);
    const edges = [];
    const line = (o) => o.loc?.[0] ?? m.loc[0];
    for (const o of m.ops) {
      if (o.k === 'INPUT' || o.k === 'DECIDE' || o.k === 'RETURN' || o.k === 'REGION') continue;
      // local variable types for later ops
      const record = (t) => { for (const d of o.defs || []) if (t && !env.has(d)) env.set(d, t); };
      const fx = o.k === 'SPAWN' ? null : fxOf(o);
      if (fx) edges.push({ kind: 'effect', fx, line: line(o), op: o.i, label: o.label });
      if (o.k === 'SPAWN') {
        const dyn = o.target && /#(public_send|send)$/.test(o.target);
        const mail = /Mailer/.test(o.target || o.recv || '');
        if (o.target && !dyn && idx.methods.has(o.target)) edges.push({ kind: 'later', to: o.target, line: line(o), op: o.i, label: o.label, via: o.async, mail });
        else if (mail) {
          const cls = ownerOf(o.target || '') || (o.recv || '').trim().split(/[ .]/)[0];
          const cands = (idx.entities.get(cls)?.members || []).filter((x) => idx.methods.get(x)?.visibility === 'public');
          edges.push({ kind: 'later', to: null, mail: true, line: line(o), op: o.i, label: o.label, dynamic: `${cls}: method picked at runtime`, candidates: cands.slice(0, 40), cls });
        } else edges.push({ kind: 'unknown', line: line(o), op: o.i, label: o.label });
        continue;
      }
      let target = o.target && idx.methods.has(o.target) ? o.target : null, conf = 'exact';
      let model = o.k === 'WRITE' && o.state !== 'ivar' ? o.model : null;
      let recvT = null;
      if (!target && o.recv && o.k !== 'WRITE' && o.name) {
        recvT = o.recv_type && isClass(o.recv_type) ? { type: o.recv_type, conf: 'exact' } : typeOfExpr(o.recv, env, m);
        if (recvT && !recvT.many) {
          const constRecv = /^[A-Z][\w:]*$/.test(o.recv.trim());
          const t = idx.findMethod(recvT.type, o.name, constRecv);
          if (t) { target = t; conf = recvT.conf === 'exact' ? 'typed' : recvT.conf; }
        }
      }
      if (o.k === 'WRITE' && o.state !== 'ivar' && !model) {
        const recvExpr = o.recv && !o.recv.endsWith('…') ? o.recv : (o.expr || '').replace(/\.\w+[!?]?(\([^)]*\)?)?\s*$/, '');
        const t = (o.recv && !o.recv.includes('…') ? typeOfExpr(o.recv, env, m) : null) || typeOfExpr(chain(o.expr || '').slice(0, -1).join('.'), env, m);
        if (t) { model = t.type; conf = t.conf === 'exact' ? 'typed' : t.conf; }
        void recvExpr;
      }
      if (o.defs?.length) {
        const t = o.k === 'WRITE' && model ? { type: model, many: false, conf } : typeOfExpr(o.expr || '', env, m) || (target && byName(o.defs[0]));
        record(t);
      }
      if (o.k === 'WRITE' && o.state === 'ivar') continue;
      if (target) {
        if (target !== m.id) edges.push({ kind: 'call', to: target, line: line(o), op: o.i, label: o.label, conf });
        resolved += conf === 'exact' ? 0 : 1;
      } else if (o.unknown && o.k === 'CALL' && !o.framework && o.recv && /[!]$/.test(o.name || '')) {
        unresolved++;
        edges.push({ kind: 'unknown', line: line(o), op: o.i, label: o.label });
      }
      if (model && models.has(model) && o.k === 'WRITE' && o.persist) {
        edges.push({ kind: 'write', model, line: line(o), op: o.i, label: o.label, persist: o.persist, conf });
        for (const c of impliedFor(model, o)) edges.push({ kind: 'implied', ...c, at: line(o), model, op: o.i, persist: o.persist, line: line(o), declLine: c.line, declFile: c.file });
      }
    }
    out.set(m.id, edges);
    for (const e of edges) if (e.to && (e.kind === 'call' || e.kind === 'later' || e.kind === 'implied')) addIn(e.to, { from: m.id, kind: e.kind, line: e.line, op: e.op, label: e.label, event: e.event, model: e.model, conf: e.conf });
  }

  // ---- rake tasks: roots read from lib/tasks/*.rake --------------------------------
  const rake = [];
  const taskDir = path.join(repoRoot, 'lib/tasks');
  for (const f of fs.existsSync(taskDir) ? fs.readdirSync(taskDir).filter((x) => x.endsWith('.rake')) : []) {
    const rel = `lib/tasks/${f}`, L = read(rel);
    const ns = [];
    let task = null;
    L.forEach((ln, i) => {
      const ind = ln.search(/\S/);
      while (ns.length && ind >= 0 && ind <= ns[ns.length - 1].ind && /^\s*end\b/.test(ln) && ind === ns[ns.length - 1].ind) { ns.pop(); return; }
      const n = /^\s*namespace\s+:(\w+)/.exec(ln);
      if (n) { ns.push({ name: n[1], ind }); return; }
      const t = /^\s*task\s+:?(\w+)/.exec(ln);
      if (t) { task = { id: `rake:${[...ns.map((x) => x.name), t[1]].join(':')}`, file: rel, line: i + 1, ind }; return; }
      if (task && /^\s*end\b/.test(ln) && ind === task.ind) { task = null; return; }
      if (!task) return;
      for (const c of ln.matchAll(/\b([A-Z][\w:]*)(?:\.new(?:\([^)]*\))?)?\.(\w+[!?]?)/g)) {
        const inst = /\.new\b/.test(c[0]);
        const target = isClass(c[1]) && idx.findMethod(c[1], c[2], !inst);
        if (target) { rake.push({ task: task.id, file: rel, line: i + 1, to: target }); addIn(target, { from: task.id, kind: 'call', line: i + 1, label: c[0], file: rel }); }
      }
    });
  }

  idx._flow = { out, inn, typeOfExpr, rake, stats: { resolved, unresolved, ms: Date.now() - t0 }, read, macroDefs };
  console.log(`flow index: ${resolved} calls typed, ${rake.length} rake call sites, ${Date.now() - t0}ms`);
  return idx._flow;
}

// ---- roots --------------------------------------------------------------------------
const snake = (s) => s.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
const VERB = { index: 'GET', show: 'GET', new: 'GET', edit: 'GET', create: 'POST', update: 'PATCH', destroy: 'DELETE' };
export function rootLabel(idx, id, hasCallers) {
  if (id.startsWith('rake:')) return { kind: 'rake', text: `rake ${id.slice(5)}` };
  const e = idx.entities.get(ownerOf(id));
  const [cls, act] = id.split('#');
  if (/^Mastodon::CLI::/.test(cls) || /::CLI\b/.test(cls)) return { kind: 'cli', text: `tootctl ${snake(cls.split('::').pop())} ${act || ''}`.replace(/_/g, '-').trim() };
  if (/^ActivityPub::Activity::/.test(cls) && act === 'perform') return { kind: 'federation', text: `another server sends ${cls.split('::').pop()}` };
  if (e?.lane === 'http' && cls.endsWith('Controller') && act) {
    if (idx.methods.get(id)?.visibility !== 'public') return { kind: 'http', text: `before ${cls.replace(/Controller$/, '')} actions (${act})`, weak: true };
    const base = '/' + cls.replace(/Controller$/, '').split('::').map(snake).join('/');
    const member = ['show', 'edit', 'update', 'destroy'].includes(act);
    const p = VERB[act] ? base + (member ? '/:id' : '') + (act === 'new' || act === 'edit' ? `/${act}` : '') : `${base}/${act}`;
    return { kind: 'http', text: `${VERB[act] || 'POST'} ${p}`, api: /^\/api\//.test(p) };
  }
  if (/^Scheduler::/.test(cls) && act === 'perform') return { kind: 'scheduled', text: `scheduled: ${cls.split('::').pop().replace(/Scheduler$/, '')}` };
  if (e?.lane === 'job' && act === 'perform' && !hasCallers) return { kind: 'job', text: `${cls.split('::').pop()} (enqueued by name elsewhere)`, weak: true };
  if (e?.lane === 'view') return { kind: 'view', text: 'from templates', weak: true };
  if (e?.lane === 'mail') return { kind: 'mail', text: 'mailer', weak: true };
  return null;
}

export function upstream(idx, repoRoot, mid, { maxNodes = 600, maxDepth = 14 } = {}) {
  const F = flowIndex(idx, repoRoot);
  const parent = new Map([[mid, null]]);
  const depth = new Map([[mid, 0]]);
  const roots = [];
  let q = [mid];
  let unreached = 0;
  while (q.length && parent.size < maxNodes) {
    const next = [];
    for (const id of q) {
      const ins = (F.inn.get(id) || []).filter((e) => e.from !== id);
      const lab = rootLabel(idx, id, ins.length > 0);
      const strong = lab && !lab.weak && lab.kind !== 'job';
      if (id !== mid && (strong || !ins.length)) {
        roots.push({ id, label: lab || { kind: 'unknown', text: 'nothing in the app calls this (called dynamically?)', weak: true } });
        if (strong) continue;
      }
      if (depth.get(id) >= maxDepth) { unreached++; continue; }
      for (const e of ins) {
        if (parent.has(e.from)) continue;
        parent.set(e.from, { to: id, ...e });
        depth.set(e.from, depth.get(id) + 1);
        next.push(e.from);
      }
    }
    q = next;
  }
  const pathOf = (r) => { const p = [r]; let c = r; while (parent.get(c)) { c = parent.get(c).to; p.push(c); } return p; };
  const strongRoots = roots.filter((r) => !r.label.weak);
  const shown = strongRoots.length ? strongRoots.concat(roots.filter((r) => r.label.weak && r.label.kind !== 'unknown')) : roots;
  const nodes = new Set(), links = [];
  const out = shown.map((r) => {
    const p = pathOf(r.id);
    p.forEach((x) => nodes.add(x));
    const steps = p.slice(0, -1).map((x) => parent.get(x));
    return { ...r, path: p, async: steps.some((e) => e?.kind === 'later'), implied: steps.some((e) => e?.kind === 'implied'), likely: steps.some((e) => e?.conf === 'name'), hops: p.length - 1 };
  });
  for (const n of nodes) { const pe = parent.get(n); if (pe) links.push({ from: n, to: pe.to, kind: pe.kind, line: pe.line, label: pe.label, event: pe.event, model: pe.model, conf: pe.conf, file: pe.file }); }
  // rake tasks are not methods: give the client what it needs to draw them
  const tasks = Object.fromEntries([...nodes].filter((n) => n.startsWith('rake:')).map((n) => [n, F.rake.find((r) => r.task === n)]));
  const byKind = {};
  for (const r of out) (byKind[r.label.kind] ||= []).push(r.id);
  return { id: mid, roots: out, byKind, links, nodes: [...nodes], tasks, truncated: parent.size >= maxNodes || unreached > 0, explored: parent.size };
}

// ---- downstream -----------------------------------------------------------------------
const FX = ['write', 'job', 'mail', 'http', 'redis', 'callback'];
export function reach(idx, repoRoot, mid, { maxNodes = 400 } = {}) {
  const F = flowIndex(idx, repoRoot);
  idx._reach ||= new Map();
  if (idx._reach.has(mid)) return idx._reach.get(mid);
  const seen = new Map([[mid, { later: false, via: null }]]);
  const r = { write: new Map(), job: new Map(), mail: new Map(), http: new Map(), redis: new Map(), callback: new Map(), methods: 0, unknown: 0 };
  let q = [mid];
  while (q.length && seen.size < maxNodes) {
    const next = [];
    for (const id of q) {
      const st = seen.get(id);
      for (const e of F.out.get(id) || []) {
        const later = st.later || e.kind === 'later';
        const key = (k, n) => { if (!r[k].has(n)) r[k].set(n, { later, via: id, line: e.line }); };
        if (e.kind === 'write') key('write', e.model);
        if (e.kind === 'effect') key(e.fx, e.label);
        if (e.kind === 'later') key(e.mail ? 'mail' : 'job', e.mail ? (e.to || e.cls) : ownerOf(e.to));
        if (e.kind === 'implied') key('callback', `${e.model}.${e.label}`);
        if (e.kind === 'unknown') r.unknown++;
        if (e.to && !seen.has(e.to)) { seen.set(e.to, { later, via: id }); next.push(e.to); }
      }
    }
    q = next;
  }
  r.methods = seen.size - 1;
  r.truncated = seen.size >= maxNodes;
  const res = { methods: r.methods, unknown: r.unknown, truncated: r.truncated };
  for (const k of FX) res[k] = [...r[k]].map(([name, v]) => ({ name, ...v }));
  idx._reach.set(mid, res);
  return res;
}

// One card: a method, its out-edges (one hop) with each target's own transitive reach.
export function flowNode(idx, repoRoot, id) {
  const F = flowIndex(idx, repoRoot);
  const m = idx.methods.get(id);
  if (!m) return null;
  const edges = (F.out.get(id) || []).map((e) => ({ ...e, reach: e.to ? brief(reach(idx, repoRoot, e.to)) : null, target: e.to ? meta(idx, e.to) : null }));
  const ins = F.inn.get(id) || [];
  return { ...meta(idx, id), edges, reach: brief(reach(idx, repoRoot, id)), callers: ins.length };
}
function meta(idx, id) {
  const m = idx.methods.get(id);
  if (!m) return { id };
  const e = idx.entities.get(m.owner);
  return { id, owner: m.owner, name: m.name, file: m.file, loc: m.loc, lane: e?.lane, sig: `${m.name}${m.params?.length ? `(${m.params.filter((p) => p.kind !== 'block').map((p) => (p.kind === 'req' ? p.name : `[${p.name}]`)).join(', ')})` : ''}`, singleton: m.singleton, visibility: m.visibility };
}
const brief = (r) => ({ methods: r.methods, write: r.write.map((x) => ({ name: x.name, later: x.later })), job: r.job.map((x) => ({ name: x.name })), mail: r.mail.map((x) => ({ name: x.name, later: x.later })), http: r.http.length, httpLater: r.http.filter((x) => x.later).length, redis: r.redis.length, callback: r.callback.length, unknown: r.unknown, truncated: r.truncated });

// The comment block right above a def, if the author wrote one.
export function docComment(idx, repoRoot, id) {
  const m = idx.methods.get(id);
  if (!m) return null;
  const L = flowIndex(idx, repoRoot).read(m.file);
  const out = [];
  for (let i = m.loc[0] - 2; i >= 0 && /^\s*#/.test(L[i]); i--) out.unshift(L[i].replace(/^\s*#\s?/, ''));
  // prose only: stop at the first YARD tag (@param, @option, @return ...)
  const prose = [];
  for (const x of out) { if (/^@\w+/.test(x.trim()) || /^(rubocop|frozen_string)/.test(x)) break; prose.push(x); }
  const t = prose.join(' ').trim();
  return t || null;
}
