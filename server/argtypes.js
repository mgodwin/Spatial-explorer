// Parameter types from callers. Ruby declares no parameter types, so a method like
// MoveService#call(migration) is untyped in the IR. But its callers usually make the
// value in a way that names the type: `current_account.migrations.build(...)`,
// `account.migrations.create!(...)`, `AccountMigration.find(id)`. When every caller that
// we can read agrees on one model, the parameter gets that type (type_conf: 'callers'),
// and the parameter's unresolved reads (`migration.account`) become reads of that model.
// Callers we cannot read are ignored; any disagreement leaves the parameter untyped.

const camel = (s) => s.replace(/(^|_)(\w)/g, (_, __, c) => c.toUpperCase());
const singular = (s) => (s.endsWith('ies') ? s.slice(0, -3) + 'y' : s.endsWith('ses') ? s.slice(0, -2) : s.endsWith('s') ? s.slice(0, -1) : s);

export function inferArgTypes(idx) {
  const models = new Map(); // id -> entity, for ActiveRecord models
  for (const e of idx.entities.values()) if (e.ar || e.table) models.set(e.id, e);
  // association name -> set of model ids it can hold
  const assoc = new Map();
  for (const e of idx.entities.values()) for (const a of e.rails?.associations || []) {
    if (a.polymorphic) continue;
    const t = a.class_name || camel(a.kind === 'has_many' || a.kind === 'has_and_belongs_to_many' ? singular(a.name) : a.name);
    if (!models.has(t)) continue;
    (assoc.get(a.name) || assoc.set(a.name, new Set()).get(a.name)).add(t);
  }
  const typeOf = (expr, meth, depth = 0) => {
    if (!expr || depth > 2) return null;
    const x = expr.trim();
    let m = /^([A-Z][\w:]*)\.(new|find|find_by!?|find_or_create_by!?|create!?|first|last|take)\b/.exec(x);
    if (m && models.has(m[1])) return m[1];
    m = /\.(\w+)\.(build|new|create!?|find|find_by!?|first|last|take|find_or_create_by!?)\b[^.]*$/.exec(x);
    if (m && assoc.get(m[1])?.size === 1) return [...assoc.get(m[1])][0];
    // association chain: `mute_relationships.create_with(...).find_or_initialize_by(...)`
    m = /^(?:[@\w]+\.)?(\w+)(?:\.(?:where|create_with|includes|order|unscoped|kept|active)\b(?:\([^()]*\))?)*\.(build|new|create!?|find|find_by!?|first|last|take|find_or_create_by!?|find_or_initialize_by|first_or_initialize|first_or_create!?)\b/.exec(x);
    if (m && assoc.get(m[1])?.size === 1) return [...assoc.get(m[1])][0];
    m = /^(@?\w+)$/.exec(x);
    if (m && meth) {
      // the latest assignment to that variable in the caller
      const asg = [...meth.ops].reverse().find((o) => o.expr && new RegExp(`^${m[1].replace('@', '\\@')}\\s*=\\s*[^=]`).test(o.expr));
      if (asg) return typeOf(asg.expr.replace(/^@?\w+\s*=\s*/, ''), meth, depth + 1);
      if (m[1].startsWith('@')) { // set in another action or a before_action of the same class
        for (const mm of idx.methods.values()) {
          if (mm.owner !== meth.owner || mm === meth) continue;
          const a2 = mm.ops.find((o) => o.k === 'WRITE' && o.field === m[1] && o.expr);
          if (a2) { const t = typeOf(a2.expr.replace(/^@?\w+\s*=\s*/, ''), mm, depth + 1); if (t) return t; }
        }
      }
    }
    return null;
  };

  const votes = new Map(); // "Method#id|i" -> Map(type -> [caller ids]) ; '?' for unknown
  for (const meth of idx.methods.values()) for (const o of meth.ops) {
    if (o.k !== 'CALL' || !o.target || !o.args) continue;
    o.args.filter((a) => !/^\w+:\s/.test(a) && !a.startsWith('&') && !a.startsWith('*')).forEach((a, i) => {
      const k = `${o.target}|${i}`;
      const t = typeOf(a, meth) || '?';
      const v = votes.get(k) || votes.set(k, new Map()).get(k);
      (v.get(t) || v.set(t, []).get(t)).push(meth.id);
    });
  }
  let typed = 0, reads = 0;
  for (const [k, v] of votes) {
    const known = [...v.keys()].filter((t) => t !== '?');
    if (known.length !== 1) continue;
    const [mid, i] = k.split('|');
    const m = idx.methods.get(mid);
    const p = m?.params?.[+i];
    if (!p || !['req', 'opt'].includes(p.kind || 'req')) continue;
    const type = known[0], e = models.get(type);
    const inp = m.ops.find((o) => o.k === 'INPUT' && o.param === +i);
    if (inp?.type) continue; // the indexer already knew
    p.type = type; p.type_from = v.get(type);
    if (inp) { inp.type = type; inp.type_conf = 'callers'; }
    typed++;
    // `param.assoc` / `param.column` reads become reads of that model
    const names = new Set([...(e.rails?.associations || []).map((a) => a.name), ...(idx.data.tables[e.table] || [])]);
    for (const o of m.ops) {
      if (o.k !== 'CALL' || o.target || o.recv !== p.name || !names.has(o.name)) continue;
      const cols = idx.data.tables[e.table] || [];
      Object.assign(o, { k: 'READ', model: type, table: e.table, attrs: [cols.includes(o.name) ? o.name : `${o.name}_id`].filter((c) => cols.includes(c)), label: `${type}#${o.name}`, unknown: false, inferred: 'callers' });
      reads++;
    }
  }
  // instance variables bound from a typed parameter's association (`@source_account =
  // migration.account`) carry that type through the rest of the class
  const typeOfAssoc = (model, name) => {
    const a = (models.get(model)?.rails?.associations || []).find((x) => x.name === name);
    const t = a && (a.class_name || camel(name));
    return t && models.has(t) ? t : null;
  };
  for (const m of idx.methods.values()) {
    const typedParams = new Map((m.params || []).filter((p) => p.type).map((p) => [p.name, p.type]));
    if (!typedParams.size) continue;
    for (const o of m.ops) {
      const mm = o.k === 'WRITE' && o.state === 'ivar' && /^@(\w+)\s*=\s*(\w+)\.(\w+)$/.exec(o.expr || '');
      if (!mm || !typedParams.has(mm[2])) continue;
      const t = typeOfAssoc(typedParams.get(mm[2]), mm[3]);
      if (!t) continue;
      const e = models.get(t), ivar = `@${mm[1]}`;
      for (const m2 of idx.methods.values()) {
        if (m2.owner !== m.owner) continue;
        for (const o2 of m2.ops) {
          if (o2.recv !== ivar) continue;
          if (o2.k === 'WRITE' && !o2.model) { Object.assign(o2, { model: t, table: e.table, inferred: 'callers' }); reads++; }
        }
      }
    }
  }
  // local variables made from a typed expression carry the type to their writes:
  // `mute = mute_relationships.find_or_initialize_by(...)` ... `mute.save!` writes Mute
  for (const m of idx.methods.values()) {
    const vars = new Map();
    for (const o of m.ops) {
      const a = o.expr && /^(\w+)\s*=\s*([^=].*)$/.exec(o.expr);
      if (a && !vars.has(a[1])) { const t = typeOf(a[2], m); if (t) vars.set(a[1], t); }
      for (const v of o.defs || []) if (!vars.has(v) && o.k === 'CALL' && o.expr) { const t = typeOf(o.expr, m); if (t) vars.set(v, t); }
      if (o.k === 'WRITE' && !o.model && vars.has(o.recv)) {
        const t = vars.get(o.recv);
        Object.assign(o, { model: t, table: models.get(t)?.table, inferred: 'local' });
        reads++;
      }
    }
  }
  return { typed, reads };
}
