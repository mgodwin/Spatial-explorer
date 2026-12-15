// Cross-method value tracing.
//
// Follows one value through the IR: into callees (argument -> parameter by
// position), into async jobs (payload -> job parameter), out through return
// fields into the callers that read that field, into persisted attributes, and
// into conditions. Upstream, it finds where a model attribute is written
// anywhere in the index, and which call sites pass a parameter in.
//
// Matching of a value inside an op is done on the op's own expression texts
// (args, kv values, condition, receiver), which the indexer captured from the
// AST; the structure (which op, which callee, which parameter) is the IR's.

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const rx = (v) => new RegExp(`(^|[^\\w@.:$])${esc(v)}(?![\\w?!])`);

function texts(o) {
  return [o.expr, o.cond, o.recv, ...(o.args || []), ...Object.values(o.kv || {}), ...(o.payload || [])].filter(Boolean);
}
const mentions = (o, r) => texts(o).some((t) => r.test(t));

// `{ ok: true, total: order.total_cents }` -> [['ok','true'], ['total','order.total_cents']]
function hashPairs(s) {
  const out = [];
  const re = /(\w+):\s*([^,{}]+(?:\{[^}]*\}[^,{}]*)?)/g;
  let m;
  while ((m = re.exec(s || ''))) out.push([m[1], m[2].trim()]);
  return out;
}

export function traceValue(idx, { method, param, field, maxDepth = 5, maxHops = 80 }) {
  const hops = [], links = [], origins = [], seen = new Set();
  const hopKey = new Set();
  const addHop = (h) => { const k = `${h.method}|${h.op}|${h.kind}`; if (!hopKey.has(k) && hops.length < maxHops) { hopKey.add(k); hops.push(h); } };
  const m0 = idx.methods.get(method);
  if (!m0) return { hops, links, origins, methods: [] };

  const inputOp = (m, name) => m.ops.find((o) => o.k === 'INPUT' && o.label === name);

  function forward(mid, v, depth, fromLink) {
    const key = `${mid}|${v}`;
    if (seen.has(key) || depth > maxDepth || hops.length >= maxHops) return;
    seen.add(key);
    const m = idx.methods.get(mid);
    if (!m) return;
    const r = rx(v);
    const inp = inputOp(m, v);
    if (inp) addHop({ method: mid, op: inp.i, kind: 'param', label: v });
    if (fromLink) links.push({ ...fromLink, to: mid, tp: inp ? `op:${inp.i}` : 'in' });
    for (const o of m.ops) {
      if (o.k === 'INPUT' || !mentions(o, r)) continue;
      const base = { method: mid, op: o.i, label: o.label };
      switch (o.k) {
        case 'WRITE':
          if (o.state === 'ivar') { // instance state: visible to this object's other methods
            const iv = /^(@\w+)/.exec(o.label)?.[1];
            addHop({ ...base, kind: 'use' });
            if (iv && iv !== v) {
              forward(mid, iv, depth, null);
              for (const h of idx.summary(mid).helpers) forward(h, iv, depth + 1, null);
            }
            break;
          }
          addHop({ ...base, kind: 'write', model: o.model, attrs: Object.entries(o.kv || {}).filter(([, x]) => r.test(x)).map(([k]) => k) }); break;
        case 'DECIDE': addHop({ ...base, kind: 'decide' }); break;
        case 'THROW': addHop({ ...base, kind: 'throw' }); break;
        case 'RETURN': {
          addHop({ ...base, kind: 'return' });
          const flds = hashPairs(o.expr || o.label).filter(([, x]) => r.test(x)).map(([k]) => k);
          for (const f of flds) toConsumers(mid, f, depth, o.i);
          if (!flds.length && (o.expr || '').trim() === v) toConsumers(mid, null, depth, o.i);
          break;
        }
        case 'SPAWN': case 'CALL': {
          const t = o.target && idx.methods.get(o.target);
          if (o.external) { addHop({ ...base, kind: 'external' }); break; }
          addHop({ ...base, kind: o.k === 'SPAWN' ? 'spawn' : 'call' });
          if (t && t.id !== mid) {
            const args = o.k === 'SPAWN' ? (o.payload || o.args || []) : (o.args || []);
            const pos = t.params.filter((p) => p.kind === 'req' || p.kind === 'opt');
            args.forEach((a, j) => {
              if (!r.test(a)) return;
              const kw = /^(\w+):\s*(.+)$/.exec(a);
              const p = kw ? t.params.find((x) => x.name === kw[1]) : pos[j];
              if (p) forward(t.id, p.name, depth + 1, { from: mid, fp: `op:${o.i}`, label: a.trim() === v ? v : `${a.trim()} → ${p.name}`, kind: o.k === 'SPAWN' ? 'async' : 'data' });
            });
          }
          break;
        }
        default: addHop({ ...base, kind: 'use' });
      }
      // local aliases: `x = <expr using v>` continues with x in this method
      for (const d of o.defs || []) if (d !== v) forward(mid, d, depth, null);
    }
  }

  // a returned field read by callers: result[:total], result.total
  function toConsumers(mid, f, depth, retOp) {
    for (const c of idx.callers.get(mid) || []) {
      const cm = idx.methods.get(c.from);
      if (!cm) continue;
      const call = cm.ops[c.op]?.defs?.length ? cm.ops[c.op] : null;
      const uses = (cm.field_uses || []).filter((u) => (f ? u.field === f : true) && (!call || u.def_op === call.i));
      for (const u of uses.slice(0, 4)) {
        links.push({ from: mid, fp: `op:${retOp}`, to: cm.id, tp: call ? `op:${call.i}` : 'in', label: f ? `:${f}` : 'return', kind: 'data' });
        if (call) addHop({ method: cm.id, op: call.i, kind: 'receives', label: f ? `${u.var}[:${f}]` : u.var });
        forward(cm.id, `${u.var}[:${u.field}]`, depth + 1, null);
        forward(cm.id, `${u.var}.${u.field}`, depth + 1, null);
      }
      if (!f && call) for (const d of call.defs) forward(cm.id, d, depth + 1, null);
    }
  }

  // upstream: where does `param.attr` come from? every write of that model attribute
  function attrOrigins(model, attr) {
    for (const m of idx.methods.values()) for (const o of m.ops) {
      if (o.k !== 'WRITE' || o.model !== model) continue;
      if (!(o.attrs || []).includes(attr) && !(o.kv && attr in o.kv)) continue;
      origins.push({ method: m.id, op: o.i, kind: 'write', label: o.label, value: o.kv?.[attr] });
      if (origins.length > 12) return;
    }
  }
  function paramOrigins(mid, name) {
    const m = idx.methods.get(mid);
    const p = m.params.findIndex((x) => x.name === name);
    for (const c of (idx.callers.get(mid) || []).slice(0, 6)) {
      const cm = idx.methods.get(c.from);
      const call = cm?.ops[c.op];
      if (!call) continue;
      const a = (call.args || call.payload || [])[p];
      origins.push({ method: cm.id, op: call.i, kind: 'passes', label: a || call.label });
      links.push({ from: cm.id, fp: `op:${call.i}`, to: mid, tp: `op:${inputOp(m, name)?.i ?? 'in'}`, label: a || name, kind: 'data', up: true });
    }
  }

  let seed;
  if (param) {
    seed = param;
    paramOrigins(method, param);
    forward(method, param, 0, null);
  } else if (field) {
    // the expression a return field is built from, traced both ways
    const rets = m0.ops.filter((o) => o.k === 'RETURN');
    const exprs = rets.flatMap((o) => hashPairs(o.expr || o.label).filter(([k]) => k === field).map(([, x]) => ({ x, o })));
    seed = exprs[0]?.x || field;
    for (const { x, o } of exprs) {
      addHop({ method, op: o.i, kind: 'return', label: `${field}: ${x}` });
      const mm = /^([a-z_]\w*)\.(\w+)$/.exec(x);
      if (mm) {
        const inp = inputOp(m0, mm[1]);
        const model = inp?.type;
        if (model) attrOrigins(model, mm[2]);
        // reads of the same attribute in this method
        const rr = rx(x);
        for (const op of m0.ops) if (op.k !== 'RETURN' && mentions(op, rr)) addHop({ method, op: op.i, kind: 'use', label: op.label });
      }
      toConsumers(method, field, 0, o.i);
    }
  }
  const methods = [...new Set([method, ...hops.map((h) => h.method), ...origins.map((o) => o.method), ...links.flatMap((l) => [l.from, l.to])])];
  return { seed, method, param, field, hops, links, origins, methods };
}
