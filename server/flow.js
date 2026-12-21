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
import { execFileSync } from 'node:child_process';

const camel = (s) => s.replace(/(^|_)(\w)/g, (_, __, c) => c.toUpperCase());
const singular = (s) => (s.endsWith('ies') ? s.slice(0, -3) + 'y' : s.endsWith('ses') ? s.slice(0, -2) : s.endsWith('s') && !s.endsWith('ss') ? s.slice(0, -1) : s);
const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const nameOf = (t) => t.slice(ownerOf(t).length + 1);

const QUERY = new Set(['where', 'create_with', 'includes', 'preload', 'eager_load', 'joins', 'left_joins', 'order', 'reorder', 'unscoped', 'kept', 'active', 'limit', 'offset', 'distinct', 'select', 'not', 'recent', 'reverse_order', 'merge', 'rewhere', 'none', 'all', 'with_list_account']);
const ONE = new Set(['find', 'find_by', 'find_by!', 'first', 'first!', 'last', 'last!', 'take', 'take!', 'sole', 'new', 'build', 'create', 'create!', 'find_or_create_by', 'find_or_create_by!', 'find_or_initialize_by', 'first_or_initialize', 'first_or_create', 'first_or_create!', 'create_or_find_by', 'create_or_find_by!', 'find_sole_by']);
const BUILTIN_VALIDATORS = new Set(['presence', 'uniqueness', 'length', 'format', 'inclusion', 'exclusion', 'numericality', 'allow_nil', 'allow_blank', 'if', 'unless', 'on', 'scope', 'message', 'acceptance', 'confirmation', 'comparison', 'absence', 'strict', 'case_sensitive', 'maximum', 'minimum', 'in', 'within', 'is', 'with', 'without']);
// Order in which Rails runs a save's callbacks
const PHASES = ['before_validation', 'validate', 'after_validation', 'before_save', 'around_save', 'before_create', 'before_update', 'around_create', 'around_update', 'after_create', 'after_update', 'after_save', 'after_commit', 'after_rollback'];

// config/routes.rb read statically (indexer/routes.rb walks the DSL's AST; nothing runs).
// Map "Controller#action" -> [{verb, path, file, line}]. Read from the working tree.
const ROUTES = new Map();
function routesFor(repoRoot) {
  if (ROUTES.has(repoRoot)) return ROUTES.get(repoRoot);
  let r = null;
  try {
    const raw = execFileSync('ruby', [path.join(path.dirname(new URL(import.meta.url).pathname), '../indexer/routes.rb'), repoRoot], { encoding: 'utf8', maxBuffer: 1 << 26 });
    const d = JSON.parse(raw);
    r = { byAction: new Map(), controllers: new Set(), count: d.routes.length, skipped: d.skipped };
    for (const x of d.routes) {
      const k = `${x.controller}#${x.action}`;
      if (!r.byAction.has(k)) r.byAction.set(k, []);
      r.byAction.get(k).push(x);
      r.controllers.add(x.controller);
    }
    console.log(`routes: ${d.routes.length} read from config/routes`);
  } catch (e) { console.log('routes: none', String(e.message).slice(0, 80)); }
  ROUTES.set(repoRoot, r);
  return r;
}

export function flowIndex(idx, repoRoot) {
  if (idx._flow) return idx._flow;
  const t0 = Date.now();
  const src = new Map();
  const atRev = idx.sha && idx.sha !== 'WORKTREE';
  if (atRev) {
    // one git call for every file we may read at this revision
    const want = new Set(['config/routes.rb']);
    for (const e of idx.entities.values()) for (const f of e.files || []) want.add(f);
    for (const m of idx.methods.values()) want.add(m.file);
    try { for (const f of execFileSync('git', ['-C', repoRoot, 'ls-tree', '-r', '--name-only', idx.sha, 'lib/tasks'], { encoding: 'utf8' }).split('\n')) if (f.endsWith('.rake')) want.add(f); } catch {}
    const list = [...want].filter(Boolean);
    const buf = execFileSync('git', ['-C', repoRoot, 'cat-file', '--batch'], { input: list.map((f) => `${idx.sha}:${f}`).join('\n') + '\n', maxBuffer: 1 << 30 });
    let pos = 0;
    for (const f of list) {
      const nl = buf.indexOf(10, pos);
      const header = buf.toString('utf8', pos, nl);
      pos = nl + 1;
      if (/ missing$/.test(header)) { src.set(f, []); continue; }
      const size = +header.split(' ')[2];
      src.set(f, buf.toString('utf8', pos, pos + size).split('\n'));
      pos += size + 1;
    }
  }
  const read = (f) => {
    if (!src.has(f)) {
      try { src.set(f, (atRev ? execFileSync('git', ['-C', repoRoot, 'show', `${idx.sha}:${f}`], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }) : fs.readFileSync(path.join(repoRoot, f), 'utf8')).split('\n')); } catch { src.set(f, []); }
    }
    return src.get(f);
  };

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

  // ---- hidden choices: methods that return one of several classes (strategy, factory,
  // dispatch by type). A call on their result fans out to every candidate, labelled with
  // what decides.
  const constRes = (name, owner) => {
    let ns = owner || '';
    for (;;) { const c = ns ? `${ns}::${name}` : name; if (isClass(c)) return c; if (!ns) return null; ns = ns.includes('::') ? ns.slice(0, ns.lastIndexOf('::')) : ''; }
  };
  const choiceCache = new Map();
  const choicesOf = (mid) => {
    if (choiceCache.has(mid)) return choiceCache.get(mid);
    choiceCache.set(mid, null);
    const m = idx.methods.get(mid);
    if (!m) return null;
    let rets = m.ops.filter((o) => o.k === 'RETURN').map((o) => ({ e: String(o.expr || o.label || '').trim(), line: o.loc?.[0] }));
    if (!rets.length) { // implicit return: the method's last expression (also `@x ||= ...` memos)
      const last = [...m.ops].filter((o) => o.k === 'CALL' && o.loc).sort((a, b) => b.loc[0] - a.loc[0] || a.loc[1] - b.loc[1])[0];
      if (last) rets = [{ e: String(last.expr || last.label || '').replace(/^@?\w+\s*\|?\|?=\s*/, '').trim(), line: last.loc[0] }];
    }
    const types = []; let klass = null, inner = null;
    for (const r of rets) {
      let mm;
      if ((mm = /^([A-Z][\w:]*)$/.exec(r.e))) { const c = constRes(mm[1], m.owner); if (c && !/Error$|Exception$/.test(c)) { types.push({ type: c, line: r.line }); klass = true; } continue; }
      if ((mm = /^([A-Z][\w:]*)\.new\b/.exec(r.e))) { const c = constRes(mm[1], m.owner); if (c) { types.push({ type: c, line: r.line }); klass = klass ?? false; } continue; }
      const ps = chain(r.e);
      let im = null, rest = ps;
      if (/^[A-Z]/.test(ps[0] || '') && ps[1]) { const c = constRes(ps[0], m.owner); im = c && idx.findMethod(c, ps[1], true); rest = ps.slice(2); }
      else if (ps[0]) { im = idx.findMethod(m.owner, ps[0].replace(/^@/, ''), m.singleton); rest = ps.slice(1); }
      const ch = im && im !== mid ? choicesOf(im) : null;
      if (!ch) continue;
      if (rest[0] === 'new' && ch.klass) { for (const t of ch.types) types.push(t); klass = false; inner = ch; }
      else if (!rest.length) { for (const t of ch.types) types.push(t); klass = ch.klass; inner = ch; }
    }
    const uniq = [...new Map(types.map((t) => [t.type, t])).values()];
    let res = null;
    if (uniq.length >= 2) {
      const firstRet = Math.min(...rets.map((r) => r.line || Infinity));
      const dec = m.ops.filter((o) => o.k === 'DECIDE' && o.loc && o.loc[0] <= firstRet).pop();
      res = { types: uniq, klass: !!klass, decider: inner?.decider || { id: mid, file: m.file, line: dec?.loc?.[0] || m.loc[0], cond: dec ? (dec.cond || dec.label) : `which one ${nameOf(mid)} returns`, how: /^case\b/.test(dec?.label || '') ? 'case' : 'if' } };
    }
    choiceCache.set(mid, res);
    return res;
  };
  // the choice behind a receiver expression: `translation_backend`, `@translation_backend`,
  // `TranslationService.configured`, `ActivityPub::Activity.factory(json, account)`
  const choiceOfRecv = (recv, m, vars) => {
    const ps = chain(recv || '');
    if (!ps.length) return null;
    if (ps.length === 1 && vars?.has(ps[0])) return vars.get(ps[0]);
    let im = null, rest = ps;
    if (/^[A-Z]/.test(ps[0]) && ps[1]) { const c = constRes(ps[0], m.owner); im = c && idx.findMethod(c, ps[1], true); rest = ps.slice(2); }
    else { im = idx.findMethod(m.owner, ps[0].replace(/^@/, ''), m.singleton); rest = ps.slice(1); }
    const ch = im ? choicesOf(im) : null;
    if (!ch) return null;
    if (rest.length === 0) return ch;
    if (rest.length === 1 && rest[0] === 'new' && ch.klass) return { ...ch, klass: false };
    return null;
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
      if (nx && (ONE.has(nx) || nx === 'new' || (nx === 'instance' && !idx.findMethod(cls, 'instance', true)))) { cur = { type: cls, many: false }; i = 2; } // X.instance: Ruby's Singleton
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

  // association options that act like callbacks: counter_cache and dependent
  const assocHooks = new Map();
  for (const id of models) {
    const hs = [];
    for (const a of [id, ...idx.ancestors(id)]) for (const as of idx.entities.get(a)?.rails?.associations || []) {
      const ln = as.file ? read(as.file)[as.line - 1] || '' : '';
      const cc = /counter_cache:\s*:?(\w+)/.exec(ln) || (/counter_cache:\s*true/.test(ln) ? [0, `${id.split('::').pop().replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()}s_count`] : null);
      const tgt = as.class_name || camel(as.name);
      if (as.kind === 'belongs_to' && cc) {
        hs.push({ on: 'create', event: 'after_create', file: as.file, line: as.line, label: `counter_cache: adds 1 to ${tgt}.${cc[1]}` });
        hs.push({ on: 'destroy', event: 'after_destroy', file: as.file, line: as.line, label: `counter_cache: subtracts 1 from ${tgt}.${cc[1]}` });
      }
      if (as.dependent && /many|has_one/.test(as.kind)) hs.push({ on: 'destroy', event: 'before_destroy', file: as.file, line: as.line, label: `dependent: ${as.dependent} on ${as.name}${as.dependent === 'destroy' ? ' (each runs its own destroy callbacks)' : as.dependent === 'delete_all' ? ' (no callbacks)' : ''}` });
    }
    if (hs.length) assocHooks.set(id, hs);
  }

  // which callbacks fire for a persistence op, in Rails order
  const phasesFor = (o, created = false) => {
    const p = o.persist || '';
    const ev = new Set(['validation', 'save']);
    if (/create|insert|new/.test(p) || o.sem?.constructs || (created && /^save!?$/.test(p))) ev.add('create');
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
  const impliedFor = (model, o, created = false) => {
    if (o.sem && o.sem.callbacks === false) return [];
    const ev = phasesFor(o, created);
    const out = [];
    for (const cb of idx.callbacks.get(model) || []) {
      if (!fires(cb.event, cb.on, ev)) continue;
      out.push({ to: cb.target, event: cb.event, file: cb.file, line: cb.line, label: cb.method, cond: cb.if ? `if ${cb.if}` : cb.unless ? `unless ${cb.unless}` : null, unknown: !cb.target });
    }
    for (const v of validatorEdges.get(model) || []) if (ev.has('validation') && (!v.on || ev.has(v.on))) out.push({ to: v.target, event: 'validate', file: v.file, line: v.line, label: v.label, cond: v.cond });
    for (const a of assocHooks.get(model) || []) if (ev.has(a.on)) out.push({ to: null, note: true, event: a.event, file: a.file, line: a.line, label: a.label });
    for (const mc of macroCallbacks.get(model) || []) if (fires(mc.event, null, ev)) out.push({ to: null, block: { file: mc.file, line: mc.line, owner: mc.owner }, event: mc.event, file: mc.declFile, line: mc.declLine, label: `${mc.event} block from \`${mc.macro}\` (${mc.owner})` });
    return out.sort((a, b) => order(a.event) - order(b.event));
  };

  // ---- resolve every method's outgoing edges ------------------------------------
  const out = new Map(), inn = new Map();
  const addIn = (to, e) => { if (!inn.has(to)) inn.set(to, []); inn.get(to).push(e); };
  // ---- columns: db/schema.rb tables, and every place a column is written or read --------
  const tables = new Map(); // table -> Set(columns)
  { const L = read('db/schema.rb'); let cur = null;
    for (const ln of L) { const t = /^\s*create_table "([^"]+)"/.exec(ln); if (t) { cur = new Set(['id']); tables.set(t[1], cur); continue; } const c = cur && /^\s*t\.\w+\s+"([^"]+)"/.exec(ln); if (c) cur.add(c[1]); if (/^\s*end\b/.test(ln)) cur = null; } }
  const plural = (w) => (/(s|x|ch|sh)$/.test(w) ? w + 'es' : /[^aeiou]y$/.test(w) ? w.slice(0, -1) + 'ies' : w + 's');
  const tableOf = (model) => {
    const e = idx.entities.get(model);
    if (e?.table && tables.has(e.table)) return e.table;
    for (const t of [plural(snake(model.replace(/::/g, ''))), plural(model.split('::').map(snake).join('_')), plural(snake(model.split('::').pop()))]) if (tables.has(t)) return t;
    for (const a of idx.ancestors(model)) { const t2 = models.has(a) && a !== model ? tableOf(a) : null; if (t2) return t2; } // STI
    return null;
  };
  const colsOf = (model) => { const t = model && tableOf(model); return t ? tables.get(t) : null; };
  // foreign keys with on_delete: the database deletes or unlinks child rows itself, no callbacks
  const fks = new Map(); // parent table -> [{child, how}]
  for (const ln of read('db/schema.rb')) { const m = /^\s*add_foreign_key "([^"]+)", "([^"]+)".*on_delete: :(\w+)/.exec(ln); if (m) { if (!fks.has(m[2])) fks.set(m[2], []); fks.get(m[2]).push({ child: m[1], how: m[3] }); } }
  const modelOfTable = (t) => { for (const mdl of models) if (tableOf(mdl) === t && !idx.ancestors(mdl).some((a) => a !== mdl && models.has(a) && tableOf(a) === t)) return mdl; return null; };
  const colEvents = []; // {model, col, mid, file, line, kind: write|read|query|serialize, how}
  const usageOf = (txt, col) => {
    const rx = new RegExp(`\\b${col}\\b\\??\\s*(\\.(nil|present|blank|empty|any|zero)\\?)?`);
    if (new RegExp(`\\b${col}\\?`).test(txt) || /^\s*(if|unless|elsif|when|return\s+\w*\s*(if|unless))\b/.test(txt) || /\b(if|unless)\b/.test(txt.slice(txt.search(rx))) || new RegExp(`\\b${col}\\.(nil|present|blank|empty|any)\\?`).test(txt) || /(&&|\|\||!\s*\w)/.test(txt)) return 'check';
    if (/\b(each|map|select|reject|find|sum|count|size|length|include\?|\+|-|\*)\b/.test(txt)) return 'compute';
    return 'read';
  };
  const recordCol = (model, col, m, line, kind, how) => {
    const cs = colsOf(model);
    if (!cs || !cs.has(col)) return;
    colEvents.push({ model, table: tableOf(model), col, mid: m.id, file: m.file, line, kind, how });
  };
  const WRITE_HASH = /\b(update!?|update_columns|update_column|update_all|create!?|new|build|insert!?|upsert|find_or_create_by!?|find_or_initialize_by|create_with|assign_attributes|first_or_create!?|where)\s*\(/;
  let resolved = 0, unresolved = 0, choices = 0;
  const fxOf = (o) => {
    const lab = `${o.recv || ''}.${o.name || ''} ${o.label || ''}`;
    if (/^(cache|redis)$/.test(o.name || '') && /^(Rails)?$/.test((o.recv || '').trim())) return null; // the accessor, not a use
    if (/Rails\.cache\b/.test(lab)) return 'cache';
    if (/\bredis\b.*\.publish\b|\bpublish\(|ActionCable\.server\.broadcast|\bbroadcast_to\b/.test(lab)) return 'broadcast';
    if (/\bupdate_index\b|Index\.(import!?|update|delete|bulk)\b/.test(lab)) return 'search';
    if (/\b(File|FileUtils|IO)\.(write|open|delete|rm|mv|cp|binwrite)|Paperclip|\.attach\(/.test(lab)) return 'file';
    if (o.external) return /HTTP|Net::HTTP|Faraday|Excon|Typhoeus/.test(o.external) ? 'http' : /Redis/.test(o.external) ? 'redis' : SERVICES.test(o.external) ? 'service' : null;
    if (/^(redis|with_redis)\b/.test(o.recv || '') || o.name === 'with_redis') return 'redis';
    if (o.mail || /Mailer\b/.test(o.recv || '') && /deliver/.test(o.label)) return 'mail';
    return null;
  };
  for (const m of idx.methods.values()) {
    const env = paramEnv(m);
    const edges = [];
    const fresh = new Set(); // variables holding a record that is not saved yet (X.new, build)
    const vars = new Map(); // local variable -> hidden choice it holds
    const line = (o) => o.loc?.[0] ?? m.loc[0];
    for (const o of m.ops) {
      if (o.k === 'DECIDE' && o.loc) {
        // bare predicates in a model's own conditions: `unless locked?`
        const self = models.has(m.owner) ? m.owner : (hosts.get(m.owner) || []).find((h) => models.has(h));
        if (self) for (const b of String(o.cond || o.label || '').matchAll(/(^|[^.\w])(\w+)\?/g)) recordCol(self, b[2], m, o.loc[0], 'read', 'check');
      }
      if (o.k === 'INPUT' || o.k === 'DECIDE' || o.k === 'RETURN' || o.k === 'REGION') continue;
      // local variable types for later ops
      const record = (t) => { for (const d of o.defs || []) if (t && !env.has(d)) env.set(d, t); };
      const fx = o.k === 'SPAWN' ? null : fxOf(o);
      if (fx) edges.push({ kind: 'effect', fx, line: line(o), op: o.i, label: fx === 'service' ? `${o.external}: ${o.label}` : o.label });
      if (o.k === 'SPAWN') {
        const dyn = o.target && /#(public_send|send)$/.test(o.target);
        const mail = /Mailer/.test(o.target || o.recv || '');
        if (o.target && !dyn && idx.methods.has(o.target)) edges.push({ kind: 'later', to: o.target, line: line(o), op: o.i, label: o.label, via: o.async, mail });
        else if (mail) {
          const cls = ownerOf(o.target || '') || (o.recv || '').trim().split(/[ .]/)[0];
          let cands = (idx.entities.get(cls)?.members || []).filter((x) => idx.methods.get(x)?.visibility === 'public');
          const sp = /send\(\s*:?["']([a-z_]*)#\{[^}]+\}([a-z_?!]*)["']/.exec(read(m.file)[line(o) - 1] || '');
          if (sp) { const f = cands.filter((x) => nameOf(x).startsWith(sp[1]) && nameOf(x).endsWith(sp[2])); if (f.length) cands = f; }
          edges.push({ kind: 'later', to: null, mail: true, line: line(o), op: o.i, label: o.label, dynamic: `${cls}: method picked at runtime`, candidates: cands.slice(0, 40), cls });
        } else edges.push({ kind: 'unknown', line: line(o), op: o.i, label: o.label });
        continue;
      }
      let target = o.target && idx.methods.has(o.target) ? o.target : null, conf = 'exact', choice = null;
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
      if (o.defs?.length && /(^|\.)(new|build|find_or_initialize_by|first_or_initialize)\b/.test(chain((o.expr || '').replace(/^@?\w+\s*\|?\|?=\s*/, '')).join('.'))) for (const d of o.defs) fresh.add(d);
      if (o.defs?.length) {
        const rhs = (o.expr || '').replace(/^@?\w+\s*\|?\|?=\s*/, '');
        const t = o.k === 'WRITE' && model ? { type: model, many: false, conf } : typeOfExpr(rhs, env, m) || (target && byName(o.defs[0]));
        record(t);
        const ch = !t && choiceOfRecv(rhs, m, vars);
        if (ch) for (const d of o.defs) vars.set(d, ch);
      }
      if ((o.k === 'READ' || o.k === 'WRITE') && o.loc) {
        const am = /^([A-Z][\w:]*)#(\w+)([?=])?$/.exec(o.label || '');
        if (am && models.has(am[1])) recordCol(am[1], am[2], m, o.loc[0], am[3] === '=' ? 'write' : 'read', am[3] === '=' ? `${am[2]} =` : usageOf(read(m.file)[o.loc[0] - 1] || '', am[2]));
      }
      if ((o.k === 'CALL' || o.k === 'WRITE' || o.k === 'READ') && o.loc) {
        const srcLn = read(m.file)[o.loc[0] - 1] || '';
        if (o.k === 'CALL' && o.name) {
          const col = o.name.replace(/[?=!]$/, '');
          const rt = !o.recv || o.recv === 'self' ? (models.has(m.owner) ? { type: m.owner } : null) : typeOfExpr(o.recv, env, m);
          if (rt && models.has(rt.type) && !rt.many) recordCol(rt.type, col, m, o.loc[0], o.name.endsWith('=') ? 'write' : 'read', o.name.endsWith('=') ? `${col} =` : usageOf(srcLn, col));
        }
        // hash keys in create/update/where calls on a model or relation
        const wm = WRITE_HASH.exec(o.expr || o.label || '') || WRITE_HASH.exec(srcLn);
        if (wm) {
          const recvExpr = chain(o.recv || (o.expr || '').replace(/^@?\w+\s*\|?\|?=\s*/, '')).slice(0, -1).join('.') || o.recv || '';
          const rt = (o.k === 'WRITE' && model && { type: model }) || (recvExpr && typeOfExpr(recvExpr, env, m)) || (!o.recv && models.has(m.owner) ? { type: m.owner } : null);
          if (rt && models.has(rt.type)) {
            const span = read(m.file).slice(o.loc[0] - 1, (o.loc[2] || o.loc[0])).join(' ');
            const isQ = /^(where|find_by|find_or_create_by!?|find_or_initialize_by)$/.test(wm[1]);
            for (const k of span.matchAll(/(?:^|[(,{\s])(\w+):\s/g)) recordCol(rt.type, k[1], m, o.loc[0], isQ && wm[1] === 'where' ? 'query' : 'write', wm[1]);
          }
        }
      }
      if (o.k === 'WRITE' && o.state === 'ivar') continue;
      if (target) {
        if (!recvT && o.recv && o.recv !== 'self') recvT = typeOfExpr(o.recv, env, m);
        if (target !== m.id) edges.push({ kind: 'call', to: target, line: line(o), op: o.i, label: o.label, conf, self: !o.recv || o.recv === 'self', name: o.name || nameOf(target), recvType: recvT && !recvT.many ? recvT.type : null });
        resolved += conf === 'exact' ? 0 : 1;
      } else if (o.k === 'CALL' && /^(public_send|send|__send__)$/.test(o.name || '') && (choice = /send\(\s*:?["']([a-z_]*)#\{([^}]+)\}([a-z_?!]*)["']/.exec(read(m.file)[line(o) - 1] || ''))) {
        // send(:"handle_#{type}") -> every method that name could be, on the receiver's class
        const [, pre, expr, post] = choice;
        const head = /^([A-Z][\w:]*)/.exec((o.recv || '').trim())?.[1];
        const rt = !o.recv || o.recv === 'self' ? { type: m.owner } : typeOfExpr(o.recv, env, m) || (head && constRes(head, m.owner) ? { type: constRes(head, m.owner) } : null);
        const pool = rt ? [rt.type, ...idx.ancestors(rt.type)].flatMap((c) => idx.entities.get(c)?.members || []) : [];
        const cands = [...new Set(pool)].filter((x) => { const nm = nameOf(x); return nm.length > pre.length + post.length && nm.startsWith(pre) && nm.endsWith(post) && x !== m.id; });
        for (const to of cands.slice(0, 20)) edges.push({ kind: 'call', to, line: line(o), op: o.i, label: `${o.label} (as ${nameOf(to)})`, conf: 'choice', name: nameOf(to), choice: { n: cands.length, id: m.id, file: m.file, line: line(o), cond: expr.trim(), how: 'send' } });
        if (cands.length) choices++;
        else edges.push({ kind: 'unknown', line: line(o), op: o.i, label: o.label });
      } else if (o.k === 'CALL' && o.recv && o.name && (choice = choiceOfRecv(o.recv, m, vars))) {
        const n = choice.types.length;
        for (const t of choice.types) {
          const to = idx.findMethod(t.type, o.name, choice.klass);
          if (to && to !== m.id) edges.push({ kind: 'call', to, line: line(o), op: o.i, label: `${o.label} (as ${t.type.split('::').pop()})`, conf: 'choice', name: o.name, recvType: t.type, choice: { n, ...choice.decider } });
        }
        choices++;
      } else if (o.k === 'CALL' && !o.recv && o.name) {
        edges.push({ kind: 'call', to: null, line: line(o), op: o.i, label: o.label, self: true, name: o.name, abstract: true });
      } else if (o.unknown && o.k === 'CALL' && !o.framework && o.recv && /[!]$/.test(o.name || '')) {
        unresolved++;
        edges.push({ kind: 'unknown', line: line(o), op: o.i, label: o.label });
      }
      if (model && models.has(model) && o.k === 'WRITE' && o.persist) {
        edges.push({ kind: 'write', model, line: line(o), op: o.i, label: o.label, persist: o.persist, conf });
        const created = /^[A-Z][\w:]*\.new\b/.test((o.recv || '').trim()) || fresh.has((o.recv || '').trim());
        if (created) edges[edges.length - 1].persist = `${o.persist} (new record)`;
        for (const c of impliedFor(model, o, created)) edges.push({ kind: 'implied', ...c, at: line(o), model, op: o.i, persist: o.persist, line: line(o), declLine: c.line, declFile: c.file });
      }
    }
    out.set(m.id, edges);
  }
  // calls on self also reach subclasses' versions (template methods: Base#save calls process_action!)
  let overrides = 0;
  for (const [mid, edges] of out) {
    const m = idx.methods.get(mid);
    const add = [];
    for (const e of edges) {
      if (e.kind !== 'call' || !e.self || !e.name) continue;
      for (const d of hosts.get(m.owner) || []) {
        const impl = `${d}#${e.name}`;
        if (impl !== e.to && idx.methods.has(impl) && idx.methods.get(impl).owner === d) { add.push({ ...e, to: impl, conf: 'override', label: `${e.label} (as ${d.split('::').pop()})` }); overrides++; }
      }
    }
    out.set(mid, edges.filter((e) => e.to || !e.abstract).concat(add));
  }
  // framework code that saves your models: Devise's sign-up creates the resource model
  const routes = read('config/routes.rb');
  const deviseModels = routes.map((l) => /devise_for\s+:(\w+)/.exec(l)?.[1]).filter(Boolean).map((n) => camel(singular(n))).filter((c) => models.has(c));
  for (const e of idx.entities.values()) {
    if (!/^Devise::RegistrationsController/.test(e.superclass || '') || !deviseModels.length) continue;
    const mid = `${e.id}#create`, m = idx.methods.get(mid);
    if (!m) continue;
    const sup = m.ops.find((o) => o.k === 'CALL' && o.name === 'super') || m.ops.find((o) => /super/.test(o.expr || o.label || ''));
    const ln = sup?.loc?.[0] ?? m.loc[0];
    const model = deviseModels[0];
    const fake = { persist: 'save', sem: { constructs: true } };
    const edges = out.get(mid);
    edges.push({ kind: 'write', model, line: ln, op: sup?.i ?? -1, label: `super (Devise saves the new ${model})`, persist: 'save (Devise, new record)', conf: 'framework' });
    for (const c of impliedFor(model, fake, true)) edges.push({ kind: 'implied', ...c, at: ln, model, op: sup?.i ?? -1, persist: 'save (Devise, new record)', line: ln, declLine: c.line, declFile: c.file, framework: 'Devise' });
  }
  for (const [mid, edges] of out) for (const e of edges) if (e.to && (e.kind === 'call' || e.kind === 'later' || e.kind === 'implied')) addIn(e.to, { from: mid, kind: e.kind, line: e.line, op: e.op, label: e.label, event: e.event, model: e.model, conf: e.conf, self: e.self, recvType: e.recvType, as: e.conf === 'override' ? ownerOf(e.to) : null });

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
      for (const c of ln.matchAll(/\b([A-Z][\w:]*)\.(new|create!?|create_with)\b/g)) {
        if (!models.has(c[1])) continue;
        for (const cb of impliedFor(c[1], { persist: 'create' }, true)) if (cb.to) { rake.push({ task: task.id, file: rel, line: i + 1, to: cb.to }); addIn(cb.to, { from: task.id, kind: 'implied', line: i + 1, label: c[0], model: c[1], event: cb.event, file: rel }); }
      }
    });
  }

  // serializers send columns out as JSON; permitted params let a form or API write them
  for (const e of idx.entities.values()) {
    for (const f of e.files || []) {
      if (/app\/serializers\//.test(f) && /Serializer$/.test(e.id)) {
        const base = e.id.replace(/Serializer$/, '').split('::').pop();
        const words = base.split(/(?=[A-Z])/);
        const model = [e.id.replace(/Serializer$/, '').replace(/^REST::/, ''), ...words.map((_, i) => words.slice(i).join(''))].find((x) => models.has(x)) || (base === 'Profile' || base === 'Credential' || base === 'Actor' ? 'Account' : null);
        if (!model) continue;
        read(f).forEach((ln, i) => {
          const a = /^\s*attributes?\s+(.+)$/.exec(ln);
          if (a) for (const k of a[1].matchAll(/:(\w+)/g)) if (!/^(if|unless|key)$/.test(k[1])) recordCol(model, k[1], { id: e.id, file: f }, i + 1, 'serialize', 'sent in API JSON');
        });
      }
      if (/app\/controllers\//.test(f)) {
        const L = read(f);
        L.forEach((ln, i) => {
          if (!/\bparams\b.*\.(permit|expect)\(|\bparams\.(permit|expect)\(/.test(ln)) return;
          const mid = [...(e.members || [])].map((x) => idx.methods.get(x)).find((mm) => mm && mm.file === f && mm.loc[0] <= i + 1 && mm.loc[2] >= i + 1);
          const named = /require\(:(\w+)\)/.exec(ln)?.[1] || /expect\((\w+):/.exec(ln)?.[1] || (mid && /^(\w+)_params$/.exec(mid.name)?.[1]);
          const model = named && [camel(named), camel(named.replace(/s$/, ''))].find((x) => models.has(x));
          if (!model) return;
          let span = '';
          for (let j = i, depth = 0; j < Math.min(L.length, i + 40); j++) { span += ' ' + L[j]; depth += (L[j].match(/[([]/g) || []).length - (L[j].match(/[)\]]/g) || []).length; if (depth <= 0 && j > i - 1 && /[)\]]/.test(L[j])) break; }
          for (const k of span.matchAll(/:(\w+)/g)) recordCol(model, k[1], mid || { id: e.id, file: f }, i + 1, 'write', 'from form / API params');
        });
      }
    }
  }
  const byCol = new Map();
  for (const ev of colEvents) { const k = `${ev.table}.${ev.col}`; if (!byCol.has(k)) byCol.set(k, []); byCol.get(k).push(ev); }
  const writesAt = new Map();
  for (const ev of colEvents) if (ev.kind === 'write') { const k = `${ev.mid}|${ev.line}`; if (!writesAt.has(k)) writesAt.set(k, new Set()); writesAt.get(k).add(ev.col); }
  const columns = { byCol, tables, tableOf, colsOf, writesAt, fks, modelOfTable, count: colEvents.length };
  idx._flow = { root: repoRoot, out, inn, typeOfExpr, rake, impliedFor, stats: { resolved, unresolved, choices, ms: Date.now() - t0 }, read, macroDefs, routes: routesFor(repoRoot), columns, assocHooks, assocTarget: (model, name) => { for (const a of [model, ...idx.ancestors(model)]) { const as = (idx.entities.get(a)?.rails?.associations || []).find((x) => x.name === name); if (as) { const c = as.class_name || camel(name.replace(/s$/, '').replace(/ie$/, 'y')); return models.has(c) ? c : constRes(c, model) || c; } } return null; } };
  console.log(`flow index: ${overrides} override edges, ${choices} choice calls, ${colEvents.length} column uses, ${resolved} calls typed, ${rake.length} rake call sites, ${Date.now() - t0}ms`);
  return idx._flow;
}

// ---- roots --------------------------------------------------------------------------
const snake = (s) => s.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
const VERB = { index: 'GET', show: 'GET', new: 'GET', edit: 'GET', create: 'POST', update: 'PATCH', destroy: 'DELETE' };
export function rootLabel(idx, id, hasCallers) {
  if (id.startsWith('rake:')) return { kind: 'rake', text: `rake ${id.slice(5)}` };
  const rm = idx.methods.get(id)?.route; // routed by the frontend itself (file-based or router.get(...) registrations)
  if (rm?.text) return { kind: rm.kind || 'http', text: rm.text, api: /^\w+ \/api\//.test(rm.text) };
  const e = idx.entities.get(ownerOf(id));
  const [cls, act] = id.split('#');
  if (/^Mastodon::CLI::/.test(cls) || /::CLI\b/.test(cls)) return { kind: 'cli', text: `tootctl ${snake(cls.split('::').pop())} ${act || ''}`.replace(/_/g, '-').trim() };
  if (/^ActivityPub::Activity::/.test(cls) && act === 'perform') return { kind: 'federation', text: `another server sends ${cls.split('::').pop()}` };
  if (/^Devise::RegistrationsController/.test(e?.superclass || '') && act === 'create') {
    const dp = idx._flow?.read('config/routes.rb').map((l) => /devise_for\s+:\w+.*path:\s*'([^']+)'/.exec(l)?.[1]).find(Boolean) || 'users';
    return { kind: 'http', text: `POST /${dp} (sign-up form, via Devise)` };
  }
  if (e?.lane === 'http' && cls.endsWith('Controller') && act) {
    if (idx.methods.get(id)?.visibility !== 'public') {
      // a before_action filter: it runs ahead of the routed actions it's declared for
      const R = idx._flow?.routes;
      if (R) {
        for (const f of e?.files || []) for (const ln of idx._flow.read(f)) {
          const b = new RegExp(`^\\s*(?:before|around|after)_action\\s+:${act.replace(/[?!]/g, '\\$&')}\\b(.*)$`).exec(ln);
          if (!b) continue;
          const only = /only:\s*(?:\[([^\]]*)\]|:(\w+))/.exec(b[1]);
          const except = /except:\s*(?:\[([^\]]*)\]|:(\w+))/.exec(b[1]);
          const list = (mm) => (mm ? (mm[1] || mm[2]).split(',').map((x) => x.trim().replace(/^:/, '')) : null);
          const on = list(only), off = list(except) || [];
          const hits = [...R.byAction.entries()].filter(([k]) => k.startsWith(cls + '#') && (!on || on.includes(k.split('#')[1])) && !off.includes(k.split('#')[1])).flatMap(([, v]) => v);
          if (hits.length) { const best = hits.find((x) => x.verb !== 'GET') || hits[0]; return { kind: 'http', text: `${best.verb} ${best.path} (before the action)`, api: /^\/api\//.test(best.path), routed: `${best.file}:${best.line}`, more: hits.length - 1 }; }
        }
      }
      return { kind: 'http', text: `before ${cls.replace(/Controller$/, '')} actions (${act})`, weak: true };
    }
    const R = idx._flow?.routes;
    const hit = R?.byAction.get(id);
    if (hit) {
      // prefer the API route when the same action is routed twice
      const best = hit.find((x) => x.verb !== 'GET' || hit.every((y) => y.verb === 'GET')) || hit[0];
      return { kind: 'http', text: `${best.verb} ${best.path}`, api: /^\/api\//.test(best.path), routed: `${best.file}:${best.line}`, more: hit.length - 1 };
    }
    // routes were read and nothing routes to this public method: not an endpoint
    if (R && R.count > 20 && R.controllers.has(cls)) return { kind: 'http', text: `${cls.replace(/Controller$/, '')}#${act} (no route points here)`, weak: true };
    const base = '/' + cls.replace(/Controller$/, '').split('::').map(snake).join('/');
    // member routes take an :id only if the controller reads one (singular resources don't)
    const usesId = (e?.files || []).some((f) => idx._flow?.read(f).some((l) => /params\[:id\]/.test(l)));
    const member = usesId && (['show', 'edit', 'update', 'destroy'].includes(act) || !VERB[act]);
    const p = base + (member ? '/:id' : '') + (VERB[act] ? (act === 'new' || act === 'edit' ? `/${act}` : '') : `/${act}`);
    return { kind: 'http', text: `${VERB[act] || 'POST'} ${p}`, api: /^\/api\//.test(p), convention: true };
  }
  // a command: "Card.auto_postpone_all_due" can land on a concern's class method (Card::Entropic.auto_postpone_all_due)
  const sch = (act === 'perform' && schedules(idx).get(cls)) || schedules(idx).get(`cmd:${id}`) ||
    (!act && id.includes('.') && [...idx.entities.values()].filter((x) => (x.include_ids || []).includes(ownerOf(id))).map((x) => schedules(idx).get(`cmd:${x.id}.${id.split('.').pop()}`)).find(Boolean));
  if (sch) return { kind: 'scheduled', text: `${sch.when}: ${cls.split('::').pop().replace(/Scheduler$/, '')}`, routed: sch.at };
  if (/^Scheduler::/.test(cls) && act === 'perform') return { kind: 'scheduled', text: `scheduled: ${cls.split('::').pop().replace(/Scheduler$/, '')}` };
  if (e?.lane === 'job' && act === 'perform' && !hasCallers) return { kind: 'job', text: `${cls.split('::').pop()} (enqueued by name elsewhere)`, weak: true };
  if (e?.lane === 'view') return { kind: 'view', text: 'from templates', weak: true };
  if (e?.lane === 'mail') return { kind: 'mail', text: 'mailer', weak: true };
  return null;
}

// Recurring jobs from config: sidekiq-scheduler (config/sidekiq.yml), sidekiq-cron (config/schedule.yml),
// Solid Queue (config/recurring.yml) and whenever (config/schedule.rb: runner "X.perform_async").
function schedules(idx) {
  if (idx._sched) return idx._sched;
  const out = new Map();
  const root = idx._flow?.root || idx.root;
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8').split('\n'); } catch { return []; } };
  const human = (v) => { v = v.replace(/['"\[\]]/g, '').split(',')[0].trim();  if (/^every\b/.test(v)) return v; const m = /^(\d+)([smhd])$/.exec(v); if (/^0 \* \* \* \*$/.test(v)) return 'hourly'; if (/^\d+ (minute|hour|day|second)s?$/.test(v)) return `every ${v}`; return m ? `every ${m[1]}${{ s: ' s', m: ' min', h: ' h', d: ' days' }[m[2]]}` : /<%|^\S+ \S+ \* \* \*$/.test(v) ? 'daily (cron)' : `cron ${v}`; };
  for (const f of ['config/sidekiq.yml', 'config/schedule.yml', 'config/recurring.yml', 'config/sidekiq_cron.yml']) {
    // one entry per block: its class (job: in Solid Queue, or a command: "Model.method") and its schedule, in either order
    const L = read(f); let cur = null;
    const flush = () => { if (cur?.key) out.set(cur.key, { when: cur.when || 'scheduled', at: cur.at }); cur = null; };
    L.forEach((l, i) => {
      if (/^\s*[\w-]+:\s*(&\w+)?\s*$/.test(l) || /^\S/.test(l)) flush();
      const w = /^\s*(every|cron|schedule|interval):\s*(.+)$/.exec(l); if (w) { cur ||= {}; cur.when = human(w[2]); }
      const c = /^\s*(?:class|job):\s*['"]?([\w:]+)/.exec(l); if (c) { cur ||= {}; cur.key = c[1]; cur.at = `${f}:${i + 1}`; }
      const cm = /^\s*command:\s*['"]([\w:]+)\.(\w+[!?]?)/.exec(l); if (cm) { cur ||= {}; cur.key = `cmd:${cm[1]}.${cm[2]}`; cur.at = `${f}:${i + 1}`; }
    });
    flush();
  }
  const W = read('config/schedule.rb'); let ev = null;
  W.forEach((l, i) => { const e = /^\s*every\s+(.+?)\s+do/.exec(l); if (e) ev = e[1].replace(/:at\s*=>|at:/, 'at').replace(/['"]/g, ''); const r = /(runner|rake)\s+['"]([\w:]+)\.(perform_async|perform_later|new)/.exec(l); if (r) out.set(r[2], { when: `every ${ev || '?'}`, at: `config/schedule.rb:${i + 1}` }); });
  idx._sched = out;
  return out;
}

export function upstream(idx, repoRoot, mid, { maxNodes = 900, maxDepth = 14 } = {}) {
  const F = flowIndex(idx, repoRoot);
  const isA = (c, d) => c === d || idx.ancestors(c).includes(d);
  const key = (id, need) => `${id}|${need || ''}`;
  const idOf = (st) => st.slice(0, st.lastIndexOf('|'));
  let explored = 0, truncated = false;
  const roots = [], links = [], nodes = new Set(), seenRoot = new Set();
  const lab0 = rootLabel(idx, mid, true);
  // one walk per direct caller, so an entry point that reaches here two different ways shows both
  const first = (F.inn.get(mid) || []).filter((e) => e.from !== mid);
  const seeds = [...new Map(first.map((e) => [e.from, e])).values()];
  for (const seed of seeds) {
    const parent = new Map([[key(mid, null), null]]);
    const depth = new Map([[key(mid, null), 0]]);
    const s0 = key(seed.from, seed.as || null);
    parent.set(s0, { to: key(mid, null), toId: mid, ...seed });
    depth.set(s0, 1);
    let q = [[seed.from, seed.as || null]];
    const budget = Math.max(150, Math.floor(maxNodes / Math.max(1, seeds.length) * 2));
    while (q.length && parent.size < budget) {
      const next = [];
      for (const [id, need] of q) {
        const k0 = key(id, need);
        const ins = (F.inn.get(id) || []).filter((e) => e.from !== id);
        const lab = rootLabel(idx, id, ins.length > 0);
        const strong = lab && !lab.weak && lab.kind !== 'job';
        if (strong || !ins.length) {
          const sk = `${id}|${seed.from}`;
          if (!seenRoot.has(sk)) {
            seenRoot.add(sk);
            const ps = []; let c = k0; while (c) { ps.push(c); c = parent.get(c)?.to; }
            const p = ps.map(idOf);
            const steps = ps.slice(0, -1).map((x) => parent.get(x));
            p.forEach((x) => nodes.add(x));
            for (let i = 0; i < ps.length - 1; i++) { const pe = parent.get(ps[i]); links.push({ from: p[i], to: p[i + 1], kind: pe.kind, line: pe.line, label: pe.label, event: pe.event, model: pe.model, conf: pe.conf, file: pe.file }); }
            roots.push({ id, label: lab || { kind: 'unknown', text: `${id.split('::').pop()}: no caller found in the app (called by name or by the framework?)`, weak: true }, path: p, async: steps.some((e) => e?.kind === 'later'), implied: steps.some((e) => e?.kind === 'implied'), likely: steps.some((e) => e?.conf === 'name' || e?.conf === 'override'), hops: p.length - 1 });
          }
          if (strong) continue;
        }
        if (depth.get(k0) >= maxDepth) { truncated = true; continue; }
        for (const e of ins) {
          if (need && e.as && !isA(need, e.as) && !isA(e.as, need)) continue;
          if (need && !e.self && !e.as && e.recvType && !isA(e.recvType, need)) continue;
          const n2 = e.as ? e.as : e.self ? need : null;
          const k2 = key(e.from, n2);
          if (parent.has(k2)) continue;
          parent.set(k2, { to: k0, toId: id, ...e });
          depth.set(k2, depth.get(k0) + 1);
          next.push([e.from, n2]);
        }
      }
      q = next;
    }
    if (parent.size >= budget) truncated = true;
    explored += parent.size;
  }
  const seenL = new Set();
  const uniqLinks = links.filter((l) => { const k = `${l.from}>${l.to}`; if (seenL.has(k)) return false; seenL.add(k); return true; });
  roots.sort((a, b) => !!a.label.weak - !!b.label.weak || a.hops - b.hops);
  const tasks = Object.fromEntries([...nodes].filter((n) => n.startsWith('rake:')).map((n) => [n, F.rake.find((r) => r.task === n)]));
  const byKind = {};
  for (const r of roots) (byKind[r.label.kind] ||= []).push(r.id);
  return { id: mid, self: lab0 && !lab0.weak ? lab0 : null, roots, byKind, links: uniqLinks, nodes: [...nodes], tasks, truncated, explored };
}

// ---- downstream -----------------------------------------------------------------------
const FX = ['write', 'job', 'mail', 'http', 'redis', 'callback', 'cache', 'broadcast', 'search', 'file'];
export function reach(idx, repoRoot, mid, { maxNodes = 400 } = {}) {
  const F = flowIndex(idx, repoRoot);
  idx._reach ||= new Map();
  if (idx._reach.has(mid)) return idx._reach.get(mid);
  const seen = new Map([[mid, { later: false, via: null }]]);
  const r = { write: new Map(), job: new Map(), mail: new Map(), http: new Map(), redis: new Map(), callback: new Map(), cache: new Map(), broadcast: new Map(), search: new Map(), file: new Map(), methods: 0, unknown: 0 };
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
        if (e.conf === 'override') continue; // a subclass's version runs only when self is that subclass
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

// Everything a method can change outside itself, each with the path that causes it.
// db writes carry their columns; destroys carry the cascade; anything that can't be undone
// (job, email, HTTP, Redis, broadcast) but happens inside a transaction is flagged: if the
// transaction rolls back, that already happened.
const IRREVERSIBLE = new Set(['job', 'mail', 'http', 'redis', 'broadcast', 'search', 'file', 'service']);
// outside systems reached through a client library (the frontend names the system)
const SERVICES = /^(Kafka|ClickHouse|Email API|Stripe|Slack|LLM|AWS|GitHub|Google|Queue|WebSocket)$/;
// Reads (get, exists?, pfcount) and client setup (Redis.new, HTTP.use) can't leak out of a rollback.
const MUTATES = { redis: /\.(set|setex|incr|incrby|decr|del|unlink|expire|publish|pfadd|sadd|srem|zadd|zrem|zincrby|lpush|rpush|lpop|rpop|ltrim|hset|hdel|hincrby|mset|getdel|multi|pipelined)\b/, http: /\.(get|post|put|patch|delete|perform|request)\b|Request\.new/ };
// "what it changes" leaves out pure reads and client setup
const readOnly = (fx, name = '') => (fx === 'service' && (/(^|\.)(createClient|connect|disconnect|producer|consumer)$/.test(name.split(': ').pop()) || !/\b(insert|send|produce|publish|put|post|create|write|delete|remove|update|upload|charge|emit)\w*\b/i.test(name.split(': ').pop()))) || (fx === 'redis' && !MUTATES.redis.test(name)) || (fx === 'cache' && /\.(read|read_multi|exist\?)\b/.test(name));
const mutates = (fx, name) => !MUTATES[fx] || MUTATES[fx].test(name || '');
const TX_EVENTS = /^(before|after|around)_(save|create|update|destroy|validation)$|^validat/;
export function effects(idx, repoRoot, mid, { maxNodes = 500 } = {}) {
  const F = flowIndex(idx, repoRoot);
  idx._effects ||= new Map();
  if (idx._effects.has(mid)) return idx._effects.get(mid);
  const txRanges = (id) => (idx.methods.get(id)?.ops || []).filter((o) => o.k === 'REGION' && /transaction/.test(o.label || o.kind || '') && o.loc).map((o) => [o.loc[0], o.loc[2]]);
  // self: the class `self` is known to be here, so a template method's subclass hook can be followed
  const seen = new Map([[mid, { later: false, tx: false, maybe: false, parent: null, line: null, self: null }]]);
  const items = new Map();
  const isSelf = (st, e) => st.self && (ownerOf(e.to) === st.self || idx.ancestors(st.self).includes(ownerOf(e.to)));
  // a node is a method, or an inherited method running for a known subclass ("id|Subclass"), so the
  // same base method reached for two subclasses follows each one's hooks
  const idOf = (k) => k.split('|')[0];
  const pathTo = (k) => { const p = []; for (let c = k; c; c = seen.get(c)?.parent) p.unshift(idOf(c)); return p; };
  const add = (key, it) => { if (!items.has(key)) items.set(key, it); };
  let q = [mid];
  while (q.length && seen.size < maxNodes) {
    const next = [];
    for (const k of q) {
      const st = seen.get(k), id = idOf(k);
      const tr = txRanges(id);
      for (const e of F.out.get(id) || []) {
        if (e.conf === 'override' && !isSelf(st, e)) continue;
        const later = st.later || e.kind === 'later';
        const afterCommit = e.kind === 'implied' && /commit|rollback/.test(e.event || '');
        const tx = !later && !afterCommit && (st.tx || tr.some(([a, b]) => e.line >= a && e.line <= b) || (e.kind === 'implied' && TX_EVENTS.test(e.event || '')));
        const maybe = st.maybe || e.conf === 'choice' || e.conf === 'guess';
        const base = { via: id, line: e.line, later, tx, maybe, path: pathTo(k) };
        if (e.kind === 'write') {
          const cols = [...(F.columns.writesAt.get(`${id}|${e.line}`) || [])];
          const op = /destroy|delete/.test(e.persist) ? 'destroy' : /new record|create|insert|find_or_create/.test(e.persist) ? 'create' : 'update';
          add(`db:${e.model}:${op}:${id}:${e.line}`, { type: 'db', model: e.model, table: F.columns.tableOf(e.model), op, persist: e.persist, columns: [...new Set(cols)], ...base });
          if (op === 'destroy') add(`cascade:${e.model}`, { type: 'cascade', model: e.model, chain: cascade(F, e.model), ...base });
        }
        if (e.kind === 'effect' && !readOnly(e.fx, e.label)) {
          const name = e.fx === 'http' && /HTTP\.(use|headers|timeout|via|follow|persistent)\b/.test(e.label) ? `HTTP request (through ${ownerOf(id).split('::').pop()})` : e.fx === 'cache' && /\.fetch\b/.test(e.label) ? 'Rails.cache.fetch (fills on a miss)' : e.label;
          add(`${e.fx}:${id}`, { type: e.fx, name, ...base, escapes: tx && !maybe && IRREVERSIBLE.has(e.fx) && (mutates(e.fx, e.label) || e.fx === 'http') });
        }
        if (e.kind === 'later') add(`job:${e.to || e.cls}`, { type: e.mail ? 'mail' : 'job', name: e.mail ? (e.to || e.cls) : ownerOf(e.to), ...base, later: st.later, escapes: tx && !maybe && !st.later });
        const self = e.kind === 'call' ? (e.self ? st.self : e.conf === 'override' ? st.self : e.recvType || null) : null;
        const nk = e.to && self && ownerOf(e.to) !== self ? `${e.to}|${self}` : e.to;
        if (e.to && !seen.has(nk)) { seen.set(nk, { later, maybe, tx: tx || (e.kind === 'implied' && TX_EVENTS.test(e.event || '')), parent: k, line: e.line, self }); next.push(nk); }
      }
    }
    q = next;
  }
  const out = [...items.values()];
  const res = { id: mid, items: out, truncated: seen.size >= maxNodes, methods: seen.size - 1 };
  idx._effects.set(mid, res);
  return res;
}
// Sibling gap check: other methods that create (or update, destroy) the same record as this one.
// What most of them also cause, and this one doesn't, is worth a look: a missed step, or on purpose.
const fxKey = (it) => it.type === 'db' ? `db|${it.model}|${it.op}` : it.type === 'cascade' ? null : `${it.type}|${(it.name || '').split('::').pop()}`;
export function gaps(idx, repoRoot, mid) {
  const F = flowIndex(idx, repoRoot);
  const mine = effects(idx, repoRoot, mid);
  const own = new Set(mine.items.map(fxKey).filter(Boolean));
  const out = [];
  // records this method writes itself, or one call down
  const writes = mine.items.filter((it) => it.type === 'db' && !it.later && !it.maybe && it.path.length <= 3 && it.op !== 'update');
  const done = new Set();
  for (const w of writes) {
    const k = `${w.model}|${w.op}`;
    if (done.has(k)) continue; done.add(k);
    const sibs = [];
    // other callers of the method that does the write (they share its callbacks, so those cancel out)
    const mineSet = new Set(mine.items.filter((it) => !it.maybe).flatMap((it) => it.path));
    if (w.via !== mid) for (const e of F.inn.get(w.via) || []) if (e.conf !== 'choice' && e.conf !== 'override' && !mineSet.has(e.from) && e.from !== mid && !sibs.includes(e.from)) sibs.push(e.from);
    for (const [id, es] of F.out) {
      if (id === mid || mineSet.has(id) || sibs.includes(id)) continue; // not my own helpers
      if (es.some((e) => e.kind === 'write' && e.model === w.model && (w.op === 'destroy' ? /destroy|delete/.test(e.persist) : /new record|create|insert|find_or_create/.test(e.persist)))) sibs.push(id);
      if (sibs.length >= 16) break;
    }
    // peers only: services, controllers, jobs, handlers, commands; not model helpers
    const peer = (id) => { const m = idx.methods.get(id); const ln = idx.entities.get(m?.owner)?.lane; return m && m.visibility !== 'private' && ln !== 'model' && ln !== 'view' && ln !== 'mail'; };
    for (let i = sibs.length - 1; i >= 0; i--) if (!peer(sibs[i])) sibs.splice(i, 1);
    // callers that only wrap a sibling are the same place
    const top = sibs.filter((id) => !sibs.some((o) => o !== id && (F.out.get(o) || []).some((e) => e.to === id))).slice(0, 10);
    if (!top.length) continue;
    const count = new Map();
    for (const id of top) for (const key of new Set(effects(idx, repoRoot, id).items.filter((it) => !it.maybe).map(fxKey).filter(Boolean))) {
      if (key.startsWith(`db|${w.model}|`) || /^(redis|cache|file)\|/.test(key) || /^db\|.*\|update$/.test(key)) continue;
      if (!count.has(key)) count.set(key, []);
      count.get(key).push(id);
    }
    const miss = [...count].filter(([key, ids]) => !own.has(key) && ids.length >= (top.length <= 2 ? top.length : Math.ceil(top.length * 0.6))).map(([key, ids]) => {
      const [type, a, b] = key.split('|');
      return { key, type, label: type === 'db' ? `${b === 'create' ? 'create' : b === 'destroy' ? 'delete' : 'update'} ${a.split('::').pop()}` : `${{ job: 'start', mail: 'send', http: 'call', redis: 'Redis', cache: 'cache', broadcast: 'broadcast', search: 'index', file: 'file' }[type] || type} ${a}`, by: ids };
    }).sort((x, y) => y.by.length - x.by.length).slice(0, 8);
    if (miss.length) out.push({ model: w.model, op: w.op, siblings: top, missing: miss });
  }
  return out;
}

// dependent: :destroy / :delete_all chains from a model, a few levels deep
function cascade(F, model, depth = 0, seen = new Set()) {
  if (depth > 3 || seen.has(model)) return [];
  seen.add(model);
  const hooks = F.assocHooks?.get(model) || [];
  const out = [];
  for (const h of hooks) {
    const m = /dependent: (\w+) on (\w+)/.exec(h.label);
    if (!m || m[1] === 'nil' || m[1] === 'false') continue;
    const target = F.assocTarget?.(model, m[2]);
    out.push({ assoc: m[2], how: m[1], model: target, then: target && m[1] === 'destroy' ? cascade(F, target, depth + 1, seen) : [] });
  }
  const t = F.columns?.tableOf(model);
  for (const fk of (t && F.columns.fks.get(t)) || []) {
    if (out.some((o) => o.model && F.columns.tableOf(o.model) === fk.child)) continue;
    const child = F.columns.modelOfTable(fk.child);
    out.push({ assoc: fk.child, how: fk.how === 'cascade' ? 'db-cascade' : fk.how === 'nullify' ? 'db-nullify' : fk.how, model: child, db: true, then: child && fk.how === 'cascade' ? cascade(F, child, depth + 1, seen) : [] });
  }
  return out;
}

// One card: a method, its out-edges (one hop) with each target's own transitive reach.
// A column is a card too: right = who writes it (where its value comes from),
// left = who reads it, grouped by how they use it.
const USE = { check: 'checks it', query: 'queries by it', compute: 'computes with it', read: 'reads it', serialize: 'sends it out' };
function columnNode(idx, repoRoot, id) {
  const F = flowIndex(idx, repoRoot);
  const key = id.slice(4), [table, col] = key.split('.');
  const C = F.columns;
  if (!C.tables.get(table)?.has(col)) return null;
  const evs = columnUses(idx, repoRoot, key).uses;
  const L = F.read('db/schema.rb');
  let line = 0, def = '';
  for (let i = 0, inT = false; i < L.length; i++) { if (new RegExp(`create_table "${table}"`).test(L[i])) inT = true; else if (inT && /^\s*end\b/.test(L[i])) break; else if (inT && new RegExp(`"${col}"`).test(L[i])) { line = i + 1; def = L[i].trim(); break; } }
  const writers = evs.filter((e) => e.kind === 'write' && idx.methods.has(e.mid));
  const rows = [], edges = [];
  let op = 0;
  rows.push({ k: 'unknown', text: def || `${table}.${col}`, lines: [line, line], op: op++ });
  for (const w of writers) {
    const i = op++;
    rows.push({ k: 'helper', text: `${w.mid.split('::').pop()} · ${w.how}`, lines: [w.line, w.line], op: i });
    edges.push({ kind: 'call', to: w.mid, line: w.line, op: i, label: w.how, conf: 'exact', reach: null, target: meta(idx, w.mid) });
  }
  const models = [...new Set(evs.map((e) => e.model))];
  return { id, owner: models[0] || table, name: col, file: 'db/schema.rb', loc: [line, 0, line, 0], lane: 'column', sig: col, column: { table, col, def, models, writers: writers.length, readers: evs.filter((e) => e.kind !== 'write').length }, edges, rows, reach: null, callers: evs.length };
}
export function columnReaders(idx, repoRoot, id) {
  const key = id.slice(4);
  const evs = columnUses(idx, repoRoot, key).uses.filter((e) => e.kind !== 'write');
  const roots = [], extra = [];
  for (const e of evs) {
    const kind = e.kind === 'read' ? (e.how in USE ? e.how : 'read') : e.kind;
    const r = { id: e.mid, label: { kind, text: `${USE[kind] || 'reads it'} · line ${e.line}` }, path: [e.mid, id], hops: 1 };
    (idx.methods.has(e.mid) ? roots : extra).push({ ...r, file: e.file, line: e.line });
  }
  const byKind = {}; for (const r of roots) (byKind[r.label.kind] ||= []).push(r);
  return { id, roots, extra, byKind, links: roots.map((r) => ({ from: r.id, to: id })), nodes: roots.map((r) => r.id), tasks: {}, truncated: false, explored: evs.length, column: true };
}

export function flowNode(idx, repoRoot, id) {
  if (id.startsWith('col:')) return columnNode(idx, repoRoot, id);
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

// Every entry point in the app, for starting from the UI: routes, commands, tasks, activities.
export function columnUses(idx, repoRoot, key) {
  const F = flowIndex(idx, repoRoot);
  const C = F.columns;
  if (!key) return { tables: C.tables.size, uses: C.count };
  const evs = C.byCol.get(key) || [];
  const seen = new Set();
  const uses = evs.filter((e) => { const k = `${e.mid}|${e.line}|${e.kind}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { key, table: key.split('.')[0], col: key.split('.')[1], models: [...new Set(uses.map((u) => u.model))], uses };
}

export function entries(idx, repoRoot) {
  const F = flowIndex(idx, repoRoot);
  if (idx._entries) return idx._entries;
  const out = [];
  for (const id of idx.methods.keys()) {
    const l = rootLabel(idx, id, (F.inn.get(id) || []).length > 0);
    if (l && !l.weak && l.kind !== 'job') out.push({ id, kind: l.kind, text: l.text });
  }
  for (const t of new Set(F.rake.map((r) => r.task))) out.push({ id: t, kind: 'rake', text: `rake ${t.slice(5)}` });
  return (idx._entries = out);
}

// What a commit changes in behavior: methods it touches, and the implied behavior of the
// models it touches (callbacks, validations, counter caches, dependents), before vs after.
export function prSummary(head, base, repoRoot, sha) {
  const git = (...a) => execFileSync('git', ['-C', repoRoot, ...a], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const subject = git('log', '-1', '--format=%s', sha).trim();
  const diff = git('diff', '-U0', `${sha}^`, sha, '--', 'app', 'lib');
  const hunks = []; // {file, old:[a,b], neu:[a,b]}
  let file = null;
  for (const l of diff.split('\n')) {
    const f = /^\+\+\+ b\/(.+)$/.exec(l); if (f) { file = f[1]; continue; }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h && file) { const oa = +h[1], on = h[2] === undefined ? 1 : +h[2], na = +h[3], nn = h[4] === undefined ? 1 : +h[4]; hunks.push({ file, old: [oa, oa + Math.max(on, 1) - 1], neu: [na, na + Math.max(nn, 1) - 1], added: nn, removed: on }); }
  }
  const touches = (m, side) => hunks.some((h) => h.file === m.file && h[side][0] <= m.loc[2] && h[side][1] >= m.loc[0]);
  const changed = [], removed = [];
  for (const m of head.methods.values()) if (touches(m, 'neu')) changed.push({ id: m.id, added: !base.methods.has(m.id) });
  for (const m of base.methods.values()) if (!head.methods.has(m.id) && touches(m, 'old')) removed.push({ id: m.id });
  // implied behavior of touched models, before and after
  const Fh = flowIndex(head, repoRoot), Fb = flowIndex(base, repoRoot);
  const files = new Set(hunks.map((h) => h.file));
  const models = [...head.entities.values()].filter((e) => (e.ar || e.table) && e.files.some((f) => files.has(f))).map((e) => e.id);
  const behavior = [];
  for (const model of models) {
    const hooks = (idx, F) => {
      const out = new Map();
      for (const ev of ['create', 'update', 'destroy']) {
        const fake = ev === 'destroy' ? { persist: 'destroy' } : { persist: ev === 'create' ? 'create' : 'update' };
        for (const c of F.impliedFor(model, fake, ev === 'create')) out.set(`${ev}|${c.event}|${c.label}`, { on: ev, event: c.event, label: c.label, to: c.to, file: c.file, line: c.line });
      }
      return out;
    };
    const a = hooks(base, Fb), b = hooks(head, Fh);
    const added = [...b].filter(([k]) => !a.has(k)).map(([, v]) => v), gone = [...a].filter(([k]) => !b.has(k)).map(([, v]) => v);
    if (!added.length && !gone.length) continue;
    // where that model is written, by event: the entry points the change reaches
    const writers = (ev) => {
      const ids = [];
      for (const [mid, es] of Fh.out) if (es.some((e) => e.kind === 'write' && e.model === model && (ev === 'destroy' ? /destroy/.test(e.persist) : ev === 'create' ? /create|new record|insert/.test(e.persist) : !/destroy|create|new record/.test(e.persist)))) ids.push(mid);
      return ids;
    };
    const evs = [...new Set([...added, ...gone].map((x) => x.on))];
    behavior.push({ model, added, removed: gone, writers: Object.fromEntries(evs.map((ev) => [ev, writers(ev).slice(0, 30)])) });
  }
  const effectsDiff = prEffects(head, base, repoRoot, changed);
  const breaks = prBreaks(head, base, repoRoot, sha, changed, git);
  return { sha, subject, hunks, changed, removed, behavior, effectsDiff, breaks };
}

// What each changed method now causes that it didn't (and the reverse), by effect, not by path.
function prEffects(head, base, repoRoot, changed) {
  const key = (it) => it.type === 'db' ? `db|${it.model}|${it.op}` : it.type === 'cascade' ? `cascade|${it.model}` : `${it.type}|${(it.name || '').split('::').pop()}`;
  const label = (it) => it.type === 'db' ? `${it.op === 'create' ? 'creates' : it.op === 'destroy' ? 'deletes' : 'updates'} ${it.model.split('::').pop()}` : it.type === 'cascade' ? `deleting ${it.model.split('::').pop()} cascades` : `${{ job: 'starts', mail: 'sends', http: 'calls', redis: 'Redis', cache: 'cache', broadcast: 'broadcasts', search: 'search index', file: 'file' }[it.type] || it.type} ${(it.name || '').split('::').pop()}`;
  const out = [];
  for (const c of changed.slice(0, 40)) {
    if (c.added || !base.methods.has(c.id)) continue;
    const a = new Map(effects(base, repoRoot, c.id).items.map((it) => [key(it), it]));
    const b = new Map(effects(head, repoRoot, c.id).items.map((it) => [key(it), it]));
    const added = [...b].filter(([k]) => !a.has(k)).map(([, it]) => ({ label: label(it), type: it.type, later: it.later, via: it.via, line: it.line, path: it.path }));
    const gone = [...a].filter(([k]) => !b.has(k)).map(([, it]) => ({ label: label(it), type: it.type, later: it.later, via: it.via, line: it.line }));
    // columns a write now sets or no longer sets
    for (const [k, it] of b) if (it.type === 'db' && a.has(k)) {
      const ca = new Set(a.get(k).columns || []), cb = new Set(it.columns || []);
      const plus = [...cb].filter((x) => !ca.has(x)), minus = [...ca].filter((x) => !cb.has(x));
      if (plus.length) added.push({ label: `${label(it)}: now sets ${plus.join(', ')}`, type: 'db', via: it.via, line: it.line });
      if (minus.length) gone.push({ label: `${label(it)}: no longer sets ${minus.join(', ')}`, type: 'db', via: it.via, line: it.line });
    }
    if (added.length || gone.length) out.push({ id: c.id, added, removed: gone });
  }
  return out;
}

// Things the change can break elsewhere, each with the places to look at.
function canBeNil(m) {
  const rs = (m?.ops || []).filter((o) => o.k === 'RETURN');
  if (!rs.length) return false;
  if (rs.some((o) => /^nil$/.test(o.label || ''))) return true;
  // `x if cond` / `return x if cond` with no return on the other side
  const top = new Map();
  for (const o of rs) { const g = o.guard?.[0]; if (!g) return false; const k = g[0]; top.set(k, (top.get(k) || new Set()).add(g[1])); }
  return [...top.values()].some((v) => !(v.has('then') && v.has('else')));
}
const testsNil = (text, name) => {
  const i = text.search(new RegExp(`\\b${name.replace(/[?!]/g, '\\$&')}(?![\\w?!])`));
  if (i < 0) return false;
  const before = text.slice(0, i), after = text.slice(i + name.length);
  return /\b(if|unless|elsif)\s+!?$|!\s*$|\b(if|unless)\b.*$/.test(before) && !/=\s*$/.test(before) || /^(&\.|\.nil\?|\.present\?|\.blank\?|\.presence|\s*\|\||\s*\?\s)/.test(after);
};
const NILCHECK = /\bif\b|\bunless\b|&\.|\.nil\?|\.present\?|\.blank\?|\|\||\.presence|\? .* :/;
function parseSchema(text) {
  const t = new Map(); let cur = null;
  for (const l of (text || '').split('\n')) {
    const c = /^\s*create_table "([^"]+)"/.exec(l); if (c) { cur = new Map(); t.set(c[1], cur); continue; }
    if (cur && /^\s*end\b/.test(l)) { cur = null; continue; }
    const col = cur && /^\s*t\.(\w+)\s+"([^"]+)"(.*)$/.exec(l);
    if (col && col[1] !== 'index') cur.set(col[2], `${col[1]}${col[3].replace(/,?\s*comment:.*$/, '')}`.trim());
  }
  return t;
}
function prBreaks(head, base, repoRoot, sha, changed, git) {
  const out = [];
  const F = flowIndex(head, repoRoot);
  const callSites = (id) => (head.callers.get(id) || []).map((c) => { const m = head.methods.get(c.from); const op = m?.ops[c.op]; const line = op?.loc?.[0]; return { from: c.from, file: m?.file, line, text: line ? (F.read(m.file)[line - 1] || '').trim() : '' }; }).filter((x) => x.file);
  for (const c of changed) {
    const a = base.methods.get(c.id), b = head.methods.get(c.id);
    if (!a || !b) continue;
    // 1. signature
    const sig = (m) => (m.params || []).map((p) => `${p.kind}:${p.name}`).join(',');
    if (sig(a) !== sig(b)) {
      const pa = new Map((a.params || []).map((p) => [p.name, p.kind])), pb = new Map((b.params || []).map((p) => [p.name, p.kind]));
      const goneP = [...pa.keys()].filter((n) => !pb.has(n)), newReq = [...pb].filter(([n, k]) => !pa.has(n) && /req/.test(k)).map(([n]) => n);
      const sites = callSites(c.id);
      const worker = /#perform$/.test(c.id);
      const show = (ps) => `(${ps.map((p) => p.kind.startsWith('key') ? `${p.name}:` : p.kind === 'opt' ? `[${p.name}]` : p.kind === 'rest' ? `*${p.name}` : p.name).join(', ')})`;
      out.push({ kind: worker ? 'job-args' : 'signature', id: c.id, text: worker
        ? `Job arguments changed ${show(a.params || [])} → ${show(b.params || [])}. Jobs already queued with the old arguments will run against the new code after deploy.`
        : `Parameters changed ${show(a.params || [])} → ${show(b.params || [])}.${goneP.length ? ` Removed: ${goneP.join(', ')}.` : ''}${newReq.length ? ` New required: ${newReq.join(', ')}.` : ''}`,
        sites: (worker ? enqueueSites(head, F, c.id) : sites).slice(0, 20), siteNote: worker ? 'places that enqueue it' : 'call sites to check' });
    }
    // 2. nil or not
    const na = canBeNil(a), nb = canBeNil(b);
    if (na !== nb) {
      const ids = [c.id, ...((F.overrides?.get?.(c.id)) || [])];
      const sites = callSites(c.id);
      // callers of the base method name dispatch here too (template method)
      const nm = c.id.split('#')[1];
      for (const [mid, es] of F.out) for (const e of es) if (e.conf === 'override' && e.to === c.id) for (const x of es.filter((y) => y.to === c.id)) sites.push({ from: mid, file: head.methods.get(mid)?.file, line: x.line, text: (F.read(head.methods.get(mid)?.file || '')[x.line - 1] || '').trim() });
      const all = [...new Map(sites.map((x) => [`${x.file}:${x.line}`, x])).values()];
      for (const x of all) x.tests = testsNil(x.text, nm);
      const checks = all.filter((x) => x.tests);
      out.push({ kind: 'nil', id: c.id, text: na
        ? `Could return nil before; now always returns a value. Every caller now gets a value where it used to get nil${checks.length ? `, and ${checks.length} of them test for nil, so that branch no longer runs` : ''}:`
        : `Can now return nil. ${all.length - checks.length} of ${all.length} caller${all.length === 1 ? '' : 's'} use the result without testing it for nil:`,
        sites: (na ? all : all.filter((x) => !x.tests)).slice(0, 20), siteNote: na ? 'callers' : 'callers that do not test for nil' });
      void ids; void nm;
    }
  }
  // 3. schema: removed, renamed or retyped columns, against code in this commit that still uses them
  let sa = '', sb = '';
  try { sa = git('show', `${sha}^:db/schema.rb`); sb = git('show', `${sha}:db/schema.rb`); } catch { /* no schema */ }
  if (sa && sb && sa !== sb) {
    const A = parseSchema(sa), B = parseSchema(sb);
    for (const [table, cols] of A) {
      const nb = B.get(table);
      if (!nb) { out.push({ kind: 'table', id: `col:${table}`, text: `Table ${table} is dropped.`, sites: [] }); continue; }
      for (const [col, def] of cols) {
        const d2 = nb.get(col);
        const uses = () => columnUses(head, repoRoot, `${table}.${col}`).uses.filter((u) => head.methods.has(u.mid)).map((u) => ({ from: u.mid, file: head.methods.get(u.mid).file, line: u.line, text: `${u.kind}: ${u.how || ''}` }));
        if (d2 === undefined) out.push({ kind: 'column', id: `col:${table}.${col}`, text: `Column ${table}.${col} is removed.`, sites: uses().slice(0, 20), siteNote: 'code that still uses it' });
        else if (d2 !== def) {
          const nullNow = /null: false/.test(def) && !/null: false/.test(d2), notNullNow = !/null: false/.test(def) && /null: false/.test(d2);
          const typeA = def.split(/[\s,]/)[0], typeB = d2.split(/[\s,]/)[0];
          if (typeA !== typeB || nullNow || notNullNow) {
            const us = columnUses(head, repoRoot, `${table}.${col}`).uses.filter((u) => head.methods.has(u.mid));
            const pick = nullNow ? us.filter((u) => u.kind !== 'write') : notNullNow ? us.filter((u) => u.kind === 'write') : us;
            out.push({ kind: 'column', id: `col:${table}.${col}`, text: `Column ${table}.${col}: ${typeA !== typeB ? `type ${typeA} → ${typeB}` : nullNow ? 'can now be NULL (readers may meet nil)' : 'can no longer be NULL (writers must set it)'}.`, sites: pick.slice(0, 20).map((u) => ({ from: u.mid, file: head.methods.get(u.mid).file, line: u.line, text: `${u.kind}: ${u.how || ''}` })), siteNote: nullNow ? 'readers' : notNullNow ? 'writers' : 'uses' });
          }
        }
      }
    }
  }
  return out;
}
function enqueueSites(idx, F, performId) {
  const out = [];
  for (const [mid, es] of F.out) for (const e of es) if (e.kind === 'later' && e.to === performId) { const m = idx.methods.get(mid); out.push({ from: mid, file: m?.file, line: e.line, text: (F.read(m?.file || '')[e.line - 1] || '').trim() }); }
  return out;
}
