// "Go to meaning": what a domain concept is, read from the code that defines it.
// Deterministic sources only: the class comment, schema columns, associations,
// validations (custom validators read line by line), the app's own English error
// messages from config/locales, constants, scopes and enums. Every fact carries
// file:line so it can be checked. An LLM may later write a one-paragraph summary
// on top of this, but must cite these facts and add no new ones.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const words = (s) => String(s || '').replace(/^@+/, '').replace(/_id$/, '').replace(/_/g, ' ').trim();

// Flattened en locale: "migrations.errors.not_found" -> "could not be found"
const LOCALES = new Map();
export function locale(root) {
  if (LOCALES.has(root)) return LOCALES.get(root);
  let flat = {};
  try {
    const dir = path.join(root, 'config/locales');
    const files = fs.readdirSync(dir).filter((f) => /(^|\.)en\.yml$/.test(f)).map((f) => path.join(dir, f));
    if (files.length) {
      const rb = `require "yaml"; require "json"; out = {}
        walk = ->(h, pre) { h.each { |k, v| key = pre.empty? ? k.to_s : "#{pre}.#{k}"; v.is_a?(Hash) ? walk.(v, key) : (out[key] = v.to_s if v.is_a?(String)) } }
        ARGV.each { |f| y = (YAML.safe_load(File.read(f), aliases: true) rescue nil); walk.(y["en"], "") if y.is_a?(Hash) && y["en"].is_a?(Hash) }
        print JSON.generate(out)`;
      flat = JSON.parse(execFileSync('ruby', ['-e', rb, ...files], { maxBuffer: 1 << 26 }).toString());
    }
  } catch { flat = {}; }
  LOCALES.set(root, flat);
  return flat;
}

const DEFAULT_MSG = { blank: "can't be blank", invalid: 'is invalid', taken: 'has already been taken', inclusion: 'is not included in the list', too_long: 'is too long', too_short: 'is too short', present: 'must be blank', confirmation: "doesn't match" };

function message(expr, loc, model) {
  const t = /I18n\.t\(\s*['"]([^'"]+)['"]/.exec(expr);
  if (t) return loc[t[1]] || words(t[1].split('.').pop());
  const sym = /^:(\w+)/.exec(expr.trim());
  if (sym) return loc[`activerecord.errors.models.${model}.attributes.${sym[1]}`] || DEFAULT_MSG[sym[1]] || words(sym[1]);
  const str = /^['"]([^'"]+)['"]/.exec(expr.trim());
  return str ? str[1] : null;
}

// "if account.moved? && account.moved_to_account_id == target_account.id"
const when = (c) => String(c || '').replace(/\.(\w+)\?/g, ' $1').replace(/&&/g, ' and ').replace(/\|\|/g, ' or ').replace(/\.exists\?/g, ' exist')
  .replace(/\b(\w+)\.id\b/g, '$1').replace(/_id\b/g, '').replace(/\./g, "'s ").replace(/s's /g, "s' ").replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

function validatesRules(v) {
  // validates :acct, presence: true, uniqueness: { scope: ... }, length: { maximum: 30 }
  const [first, ...rest] = v.args.split(/,\s*(?=\w+:)/);
  const attrs = first.split(',').map((a) => words(a.trim().replace(/^:/, ''))).filter(Boolean).join(', ');
  const out = [];
  for (const r of rest) {
    const m = /^(\w+):\s*(.*)$/.exec(r.trim());
    if (!m) continue;
    const [, k, val] = m;
    if (k === 'presence' && /true/.test(val)) out.push(`${attrs} is required`);
    else if (k === 'uniqueness') out.push(`${attrs} is unique${/scope:\s*:?(\w+)/.test(val) ? ` per ${words(/scope:\s*:?(\w+)/.exec(val)[1])}` : ''}`);
    else if (k === 'length') { const mx = /maximum:\s*([\w:]+)/.exec(val), mn = /minimum:\s*([\w:]+)/.exec(val); out.push(`${attrs} length ${mn ? `≥ ${mn[1]}` : ''}${mn && mx ? ', ' : ''}${mx ? `≤ ${mx[1]}` : ''}`); }
    else if (k === 'inclusion' || k === 'format' || k === 'numericality') out.push(`${attrs}: ${k} ${val.replace(/[{}]/g, '').trim()}`.slice(0, 80));
    else if (!/^(if|unless|on|allow_nil|allow_blank|message)$/.test(k)) out.push(`${attrs}: ${k}`);
  }
  return out;
}

export function meaning(idx, root, id) {
  const e = idx.entities.get(id);
  if (!e) return null;
  const file = e.files?.[0];
  let src = [];
  try { src = fs.readFileSync(path.join(root, file), 'utf8').split('\n'); } catch {}
  const loc = locale(root);
  // a model's own declarations plus those of the concerns it includes
  const mods = [e, ...(e.include_ids || []).map((x) => idx.entities.get(x)).filter((x) => x && !x.ar && !x.table)];
  const R = { ...(e.rails || {}), associations: mods.flatMap((x) => x.rails?.associations || []), validations: mods.flatMap((x) => (x.rails?.validations || []).map((v) => ({ ...v, owner: x.id }))), callbacks: mods.flatMap((x) => (x.rails?.callbacks || []).map((c) => ({ ...c, target: c.target || (c.method ? `${x.id}#${c.method}` : null) }))) };
  const at = (line, f = file) => ({ file: f, line });

  // the comment right above the class line, skipping schema annotations
  const start = e.locs?.[0]?.[1] || 1;
  const doc = [];
  for (let i = start - 2; i >= 0 && /^\s*#/.test(src[i] || ''); i--) doc.unshift(src[i].replace(/^\s*#\s?/, ''));
  const about = doc.join(' ').includes('Schema Information') ? '' : doc.join(' ').trim();

  // fields: columns, with foreign keys folded into the association they implement
  const assocBy = new Map((R.associations || []).map((a) => [a.foreign_key || `${a.name}_id`, a]));
  const ctype = {};
  for (const l of src) { const m = /^#\s+(\w+)\s+:(\w+)/.exec(l); if (m) ctype[m[1]] = m[2]; }
  const fields = (idx.data.tables[e.table] || []).filter((c) => !/^(id|created_at|updated_at)$/.test(c)).map((c) => {
    const a = assocBy.get(c);
    return a ? { name: words(a.name), type: a.class_name || a.name.replace(/(^|_)(\w)/g, (_, __, x) => x.toUpperCase()), link: true } : { name: words(c), type: ctype[c] || null };
  });

  const links = (R.associations || []).filter((a) => a.kind !== 'belongs_to').map((a) => ({ kind: a.kind, name: words(a.name), type: a.class_name || null, through: a.through ? words(a.through) : null, ...at(a.line) }));

  // business rules
  const model = id.replace(/::/g, '/').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const rules = [];
  for (const v of R.validations || []) {
    if (v.kind === 'validates') for (const r of validatesRules(v)) rules.push({ text: r, ...at(v.line, v.file) });
    for (const mname of v.methods || []) {
      const m = idx.methods.get(`${v.owner || id}#${mname}`) || idx.methods.get(`${id}#${mname}`);
      if (!m) continue;
      let msrc = src;
      if (m.file !== file) { try { msrc = fs.readFileSync(path.join(root, m.file), 'utf8').split('\n'); } catch { continue; } }
      const lines = msrc.slice(m.loc[0] - 1, m.loc[2]);
      let guard = null;
      lines.forEach((l, i) => {
        const g = /^\s*(if|elsif|unless)\s+(.+)$/.exec(l);
        if (g) guard = (g[1] === 'unless' ? 'unless ' : 'when ') + when(g[2]);
        else if (/^\s*else\s*$/.test(l)) guard = guard ? guard.replace(/^when /, 'unless ').replace(/^unless (?!.*unless)/, 'when ') : null;
        const ea = /errors\.add\(\s*:(\w+)\s*,\s*(.+?)\)\s*(?:(if|unless)\s+(.+))?$/.exec(l);
        if (!ea) return;
        const msg = message(ea[2], loc, model);
        const cond = ea[3] ? `${ea[3] === 'if' ? 'fails when' : 'fails unless'} ${when(ea[4])}` : guard ? `fails ${guard}` : '';
        rules.push({ text: `${ea[1] === 'base' ? '' : words(ea[1]) + ' '}${msg || 'is invalid'}`.trim(), cond, ...at(m.loc[0] + i, m.file) });
      });
    }
  }

  const consts = (e.consts || []).map((c) => (typeof c === 'string' ? { name: c } : c));
  const constLines = src.map((l, i) => [l, i + 1]).filter(([l]) => /^\s*[A-Z][A-Z0-9_]+\s*=/.test(l) && l.trim().length < 70 && !/[\[{(]\s*$/.test(l)).map(([l, n]) => ({ text: l.trim().replace(/\.freeze$/, ''), ...at(n) }));
  const scopes = src.map((l, i) => [l, i + 1]).filter(([l]) => /^\s*scope\s+:/.test(l)).map(([l, n]) => ({ name: words(/scope\s+:(\w+)/.exec(l)[1]), ...at(n) }));
  const enums = src.map((l, i) => [l, i + 1]).filter(([l]) => /^\s*enum\s/.test(l)).map(([l, n]) => ({ text: l.trim().replace(/^enum\s+/, ''), ...at(n) }));

  // who creates / changes / reads it (from the IR)
  let writers = 0, readers = 0;
  const writerIds = new Map(), readerIds = new Map();
  for (const m of idx.methods.values()) for (const o of m.ops || []) {
    if (o.model !== id) continue;
    const bag = o.k === 'WRITE' ? writerIds : o.k === 'READ' ? readerIds : null;
    if (!bag) continue;
    if (o.k === 'WRITE') writers++; else readers++;
    bag.set(m.id, (bag.get(m.id) || 0) + 1);
  }
  // models that point at this one (`has_many :mute_relationships, class_name: 'Mute'`)
  const camel = (s) => s.replace(/(^|_)(\w)/g, (_, __, c) => c.toUpperCase());
  const sing = (s) => (s.endsWith('ies') ? s.slice(0, -3) + 'y' : s.endsWith('s') ? s.slice(0, -1) : s);
  const inbound = [];
  for (const o of idx.entities.values()) for (const a of o.rails?.associations || []) {
    if (a.polymorphic || o.id === id) continue;
    const t = a.class_name || camel(/many/.test(a.kind) ? sing(a.name) : a.name);
    if (t !== id) continue;
    // a concern's association belongs to the models that include it
    const owners = o.kind !== 'module' && (o.ar || o.table) ? [o.id] : [...idx.entities.values()].filter((x) => x.kind !== 'module' && (x.ar || x.table) && (x.include_ids || []).includes(o.id)).map((x) => x.id);
    for (const from of owners) inbound.push({ from, name: a.name, kind: a.kind, via: o.id !== from ? o.id : undefined });
  }

  // What you can do to it. Lifecycle verbs (create/update/destroy) with the callbacks
  // each one runs, and the model's own public methods that change something.
  const fxOf = (mid) => {
    const f = idx.methodFull(mid);
    if (!f) return null;
    const p = f.ports || {}, sm = f.summary || {};
    const all = (k) => [...(p[k] || []), ...(sm[k] || [])];
    const uniq = (xs) => [...new Set(xs.filter(Boolean))];
    return {
      writes: uniq(all('writes').map((o) => o.model)).slice(0, 4),
      later: uniq(all('spawns').map((o) => o.target || o.label)).slice(0, 4),
      external: uniq(all('external').map((o) => o.external)).slice(0, 3),
      calls: uniq(all('calls').map((o) => o.target).filter((t) => t && !mods.some((x) => t.startsWith(`${x.id}#`) || t.startsWith(`${x.id}.`)))).slice(0, 4),
    };
  };
  const PHASES = {
    create: /^(before|after|around)_(validation|save|create)$|^after_(create|save)_commit$/,
    update: /^(before|after|around)_(validation|save|update)$|^after_(update|save)_commit$/,
    destroy: /^(before|after|around)_destroy$|^after_destroy_commit$/,
  };
  const lifecycleActions = Object.entries(PHASES).map(([verb, re]) => {
    const cbs = (R.callbacks || []).filter((c) => re.test(c.event) || ((c.event === 'after_commit' || c.event === 'after_rollback') && (!c.on || c.on.includes(verb))))
      .map((c) => ({ event: c.event.replace(/_/g, ' '), what: words(c.method || 'block'), target: c.target || null, cond: c.if || c.unless ? `${c.if ? 'if' : 'unless'} ${String(c.if || c.unless).replace(/^:/, '').replace(/_/g, ' ')}` : '', fx: c.target ? fxOf(c.target) : null, ...at(c.line, c.file) }));
    return { verb, callbacks: cbs };
  }).filter((a) => a.callbacks.length);
  const ownMethods = [];
  for (const x of mods) for (const mid of x.members || []) {
    const m = idx.methods.get(mid);
    if (!m || m.visibility !== 'public' || m.singleton || /=$/.test(m.name)) continue;
    const fx = fxOf(mid);
    const effects = fx ? fx.writes.length + fx.later.length + fx.external.length : 0;
    if (!effects && !/!$/.test(m.name)) continue;
    const weight = effects * 2 + (fx?.calls.length || 0) + (/!$/.test(m.name) ? 2 : 0);
    ownMethods.push({ id: mid, name: m.name, fx, weight, from: x.id !== id ? x.id : undefined });
  }
  ownMethods.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
  const actions = { lifecycle: lifecycleActions, methods: ownMethods.slice(0, 14), more: Math.max(0, ownMethods.length - 14) };

  return {
    id, kind: e.ar || e.table ? 'record' : e.lane, table: e.table || null, file, line: start,
    about, fields, links, rules, constants: constLines.slice(0, 6), scopes: scopes.slice(0, 8), enums,
    lifecycle: (R.callbacks || []).map((c) => ({ event: c.event.replace(/_/g, ' '), what: words(c.method || 'block'), ...at(c.line, c.file) })).slice(0, 8),
    usage: { writes: writers, reads: readers, writers: [...writerIds.keys()].slice(0, 12), readers: [...readerIds.keys()].slice(0, 12) },
    inbound: inbound.slice(0, 12),
    actions,
    note: consts.length && !constLines.length ? consts.map((c) => c.name).join(', ') : undefined,
  };
}
