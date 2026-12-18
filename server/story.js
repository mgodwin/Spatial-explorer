// Behavioral story of a method: the middle-zoom representation.
//
// A story is the method's IR ops compressed into the steps a reader needs to
// understand what it *does*: guard clauses, loads, calls into other components
// (with the effects they cause), writes (with the callbacks they fire), async
// work, external requests, failures and what comes back. Structure comes from
// the IR: transaction regions, loops, branches and rescue handlers become
// blocks. Same-class helpers are inlined (their steps are the behavior), so a
// service reads as one flow rather than a list of methods.
//
// Everything here is derived from IR ops; a step always points back at the op
// (in this method) that causes it, so ports and edges still anchor to it.
// Unresolved operations stay visible as `unknown` steps.

const COMMIT_EVENTS = new Set(['after_commit', 'after_create_commit', 'after_update_commit', 'after_save_commit', 'after_destroy_commit']);
const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const short = (id) => { const o = ownerOf(id).split('::').pop(); return o + id.slice(ownerOf(id).length); };
const shortModel = (s) => (s || '').split('::').pop();
const clip = (s, n = 48) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

function callbacksFor(idx, o) {
  if (o.k !== 'WRITE' || !o.model || !o.lifecycle_events?.length) return [];
  return (idx.callbacks.get(o.model) || [])
    .filter((cb) => o.lifecycle_events.includes(cb.event) || (cb.event === 'validate' && o.sem?.validations))
    .filter((cb) => cb.event !== 'validate' && !cb.event.startsWith('around') && !/validation/.test(cb.event));
}
const cbStep = (cb) => ({ t: 'step', kind: 'callback', text: cb.target ? short(cb.target) : cb.method, sub: cb.event, target: cb.target });

// What calling another component causes, one level deep (its own ops plus its
// same-class helpers). Used to annotate a call step.
function effectsOf(idx, target) {
  const m = idx.methods.get(target);
  if (!m) return null;
  const sm = idx.summary(target);
  const ops = [...m.ops, ...sm.writes, ...sm.spawns, ...sm.external, ...sm.throws, ...sm.emits];
  const writes = [], spawns = [], ext = [], throws = [], commit = [], cbs = [];
  for (const o of ops) {
    if (o.k === 'WRITE' && o.state !== 'ivar') {
      writes.push(o.model ? `${shortModel(o.model)}${o.persist ? '.' + o.persist : ''}` : clip(o.label, 30));
      for (const cb of callbacksFor(idx, o)) (COMMIT_EVENTS.has(cb.event) ? commit : cbs).push(cb);
    } else if (o.k === 'SPAWN') spawns.push(o.target ? short(o.target) : o.label);
    else if (o.k === 'CALL' && o.external) ext.push(o.external);
    else if (o.k === 'THROW') throws.push(o.exc);
  }
  const uniq = (a) => [...new Set(a)];
  const uniqCb = (a) => [...new Map(a.map((c) => [c.target || c.method, c])).values()];
  const slim = (cb) => ({ event: cb.event, method: cb.method, target: cb.target });
  const fx = { writes: uniq(writes), spawns: uniq(spawns), ext: uniq(ext), throws: uniq(throws), commit: uniqCb(commit).map(slim), cbs: uniqCb(cbs).map((c) => (c.target ? short(c.target) : c.method)) };
  return Object.values(fx).some((x) => x.length) ? fx : null;
}

export function frameOf(o, ops) {
  const F = [];
  for (const c of o.ctx || []) {
    const [kind, id] = c.split(':');
    if (kind === 'transaction') F.push({ id: `t${id}`, at: +id, kind: 'txn', label: ops[+id]?.target_model ? `${shortModel(ops[+id].target_model)}.transaction` : 'transaction', op: +id });
  }
  for (const [d, br] of o.guard || []) {
    const dop = ops[d];
    if (!dop) continue;
    if (br.startsWith('rescue')) F.push({ id: `r${d}:${br}`, at: d, kind: 'rescue', label: br.replace(/^rescue\s*/, '') || 'StandardError', op: d });
    else if (dop.loop || br === 'loop') F.push({ id: `l${d}`, at: d, kind: 'loop', label: dop.label, op: d });
    else if (!/^(if|unless|case|when|while|until)\b/.test(dop.label || '') && br === 'then') F.push({ id: `b${d}:${br}`, at: d, kind: 'within', label: dop.label, op: d });
    else F.push({ id: `b${d}:${br}`, at: d, kind: 'if', label: br === 'else' ? negate(dop) : cond(dop), op: d, br });
  }
  return F.sort((a, b) => a.at - b.at);
}
const cond = (d) => clip((d.label || '').replace(/^(if|unless|while|until|case|when)\s+/, (m) => m), 60);
const negate = (d) => clip(/^if /.test(d.label) ? d.label.replace(/^if /, 'unless ') : /^unless /.test(d.label) ? d.label.replace(/^unless /, 'if ') : `else of ${d.label}`, 60);

// one IR op -> zero or one step
function stepFor(idx, m, o, ops, ctx) {
  const at = { op: o.i };
  switch (o.k) {
    case 'READ':
      if (o.attr_read || o.assoc || o.lazy) return null;
      return { t: 'step', kind: 'read', text: shortModel(o.model || o.label), sub: o.query || '', ...at };
    case 'WRITE': {
      if (o.state === 'ivar') return null;
      const kv = Object.entries(o.kv || {}).map(([k, v]) => `${k}: ${clip(v, 18)}`);
      const cbs = callbacksFor(idx, o);
      const fields = Object.keys(o.kv || {}).length ? Object.keys(o.kv) : [...new Set([...(o.args || []).join(' ').matchAll(/(?:^|[(,\s])(\w+):\s/g)].map((x) => x[1]))];
      return {
        t: 'step', kind: 'write', model: o.model || null, persist: o.persist || null, fields: fields.length ? fields : (o.attrs || []),
        creates: /^(create!?|new|build|insert!?|append|<<|find_or_create_by!?|first_or_create!?|create_with)$/.test(o.persist || ''),
        removes: /^(destroy!?|delete|destroy_all|delete_all|discard)$/.test(o.persist || ''),
        text: o.model ? `${shortModel(o.model)}.${o.persist || (o.dirty ? (o.attrs || [])[0] + '=' : 'write')}` : clip(o.label, 40),
        sub: kv.length ? kv.slice(0, 2).join(', ') + (kv.length > 2 ? ` +${kv.length - 2}` : '') : (o.attrs || []).join(', '),
        bulk: !!o.bulk, skipsCallbacks: o.sem && !o.sem.callbacks ? (idx.callbacks.get(o.model) || []).length : 0,
        inline: cbs.filter((c) => !COMMIT_EVENTS.has(c.event)).map((c) => (c.target ? short(c.target) : c.method)),
        commit: cbs.filter((c) => COMMIT_EVENTS.has(c.event)).map((c) => ({ event: c.event, method: c.method, target: c.target })), ...at,
      };
    }
    case 'SPAWN':
      return { t: 'step', kind: 'spawn', text: o.target ? short(o.target) : o.label, sub: (o.payload || []).join(', '), target: o.target, ...at };
    case 'EMIT':
      return { t: 'step', kind: 'emit', text: o.event || o.label, ...at };
    case 'THROW':
      return { t: 'step', kind: 'throw', text: shortModel(o.exc), ...at };
    case 'RETURN': {
      // the implicit return of a tail expression that is itself an effect is that effect, not a second step
      const prev = ops[o.i - 1];
      if (!o.explicit && !o.fields?.length && prev && prev.k !== 'RETURN' && (prev.label === o.label || (o.loc && prev.loc && String(o.loc) === String(prev.loc)) || (prev.expr && o.label && prev.expr.startsWith(o.label.replace(/…$/, ''))))) return null;
    }
      return { t: 'step', kind: 'return', text: o.fields?.length ? `{ ${o.fields.join(', ')} }` : clip(o.label, 40), fields: o.fields || [], ...at };
    case 'CALL': {
      if (o.external) return { t: 'step', kind: 'ext', text: o.external, sub: clip(o.label, 40), ...at };
      if (o.mail) return { t: 'step', kind: 'ext', text: 'Email', sub: o.target ? short(o.target) : clip(o.label, 40), target: o.target, mail: true, ...at };
      if (o.target && o.target !== m.id) {
        const own = ctx.own.has(ownerOf(o.target));
        if (own && ctx.depth < 3 && !ctx.seen.has(o.target) && idx.methods.has(o.target)) {
          const h = idx.methods.get(o.target);
          const inner = build(idx, h, { ...ctx, depth: ctx.depth + 1, seen: new Set([...ctx.seen, o.target]) }, o.i);
          const kids = inner.filter((s) => !(s.t === 'step' && s.kind === 'return'));
          if (!kids.length) return null; // pure helper: no behavior to show at this level
          return { t: 'block', kind: 'helper', label: short(o.target), target: o.target, op: o.i, children: kids, registeredAs: registeredAs(idx, o.target) };
        }
        if (own) return null;
        const fx = effectsOf(idx, o.target);
        // constructors and predicates without effects are plumbing, not behavior
        if (!fx && (/#initialize$/.test(o.target) || /[?]$/.test(o.target))) return null;
        return { t: 'step', kind: 'call', text: short(o.target), sub: clip((o.args || []).join(', '), 36), target: o.target, fx, ...at };
      }
      if (o.unknown && !o.framework && !o.opaque && !/[?]$/.test(o.name || '') && !o.attr_read) {
        return { t: 'step', kind: 'unknown', text: clip(o.label, 40), sub: clip((o.args || []).join(', '), 30), ...at };
      }
      return null;
    }
    default: return null;
  }
}

// Build the block tree for one method. `viaOp` re-anchors inlined helper steps
// on the call site in the outer method.
function build(idx, m, ctx, viaOp = null) {
  const ops = m.ops;
  const root = { children: [] };
  const stack = [{ id: null, node: root }];
  for (const o of ops) {
    const s = stepFor(idx, m, o, ops, ctx);
    if (!s) continue;
    if (viaOp != null) { s.src ||= `${m.id}:${o.i}`; s.via ||= m.id; s.op = viaOp; }
    else s.src ||= `${m.id}:${o.i}`;
    const F = frameOf(o, ops);
    let k = 0;
    while (k < F.length && k + 1 < stack.length && stack[k + 1].id === F[k].id) k++;
    stack.length = k + 1;
    for (const f of F.slice(k)) {
      const b = { t: 'block', kind: f.kind, label: f.label, op: viaOp ?? f.op, dec: f.kind === 'if' ? f.op : undefined, br: f.kind === 'if' ? f.br : undefined, via: viaOp != null ? true : undefined, children: [] };
      stack[stack.length - 1].node.children.push(b);
      stack.push({ id: f.id, node: b });
    }
    stack[stack.length - 1].node.children.push(s);
  }
  return compress(root.children);
}

function compress(nodes) {
  const out = [];
  for (let n of nodes) {
    if (n.t === 'block') {
      n.children = compress(n.children);
      if (!n.children.length) continue;
      // guard clause: a branch whose only behavior is to leave
      const leaves = n.children.every((c) => c.t === 'step' && (c.kind === 'return' || c.kind === 'throw'));
      // ...but an if/else where both branches end is a decision between outcomes, not a guard
      const otherBranch = nodes.some((x) => x !== n && x.t === 'block' && x.kind === 'if' && x.dec != null && x.dec === n.dec);
      if (n.kind === 'if' && leaves && n.children.length <= 2 && !otherBranch) {
        const c = n.children[n.children.length - 1];
        n = { t: 'step', kind: 'guard', text: n.label, sub: c.kind === 'throw' ? `raises ${c.text}` : `returns ${c.text}`, op: c.op, exits: c.kind };
      }
      // a branch around one step reads better as a conditional step
      if (n.t === 'block' && n.kind === 'if' && n.children.length === 1 && n.children[0].t === 'step') {
        n = { ...n.children[0], cond: n.label };
      }
      // in a rescue handler, unresolved calls on the exception are detail (still visible at flow/source LOD)
      if (n.t === 'block' && n.kind === 'rescue') {
        const kept = n.children.filter((c) => !(c.t === 'step' && c.kind === 'unknown'));
        if (kept.length) n.children = kept;
      }
      // single-child helper blocks read better flat
      if (n.t === 'block' && n.kind === 'helper' && n.children.length === 1 && n.children[0].t === 'step') {
        n = { ...n.children[0], via: n.target };
      }
    }
    const prev = out[out.length - 1];
    // Mailer.receipt(order).deliver_now: building the message and sending it are one effect
    if (prev && n.t === 'step' && n.mail && prev.t === 'step' && (prev.kind === 'call' || prev.mail) && prev.target === n.target) { out[out.length - 1] = n; continue; }
    // render(...) and the implicit tail return of the same render are one exit
    if (prev && n.t === 'step' && n.kind === 'return' && prev.t === 'step' && prev.kind === 'return' && (n.cond || '') === (prev.cond || '')) continue;
    // merge runs of loads / unresolved calls
    if (prev && n.t === 'step' && prev.t === 'step' && n.kind === prev.kind && (n.kind === 'read' || n.kind === 'unknown')) {
      prev.more = (prev.more || []).concat(n.text);
      continue;
    }
    out.push(n);
  }
  // rescue handlers read as "on X → ..." after the main path
  const rescues = out.filter((n) => n.t === 'block' && n.kind === 'rescue');
  const main = out.filter((n) => !(n.t === 'block' && n.kind === 'rescue'));
  return hoistCommit(main).concat(rescues);
}

// after_commit callbacks fired by writes inside a transaction run when the
// transaction commits: draw them after the transaction box, not inside it.
// Async work enqueued inside a transaction is flagged (it can run before commit).
function hoistCommit(nodes) {
  const out = [];
  for (const n of nodes) {
    out.push(n);
    if (n.t !== 'block' || n.kind !== 'txn') continue;
    const commit = new Map();
    const walk = (xs) => {
      for (const x of xs) {
        if (x.t === 'block') walk(x.children);
        else {
          for (const cb of x.commit || []) commit.set(cb.target || cb.method, cb);
          for (const cb of x.fx?.commit || []) commit.set(cb.target || cb.method, cb);
          if (x.kind === 'spawn') x.warn = 'enqueued inside transaction';
          if (x.fx?.spawns?.length) x.warn = 'enqueues async work inside transaction';
          if (x.commit) x.commit = [];
          if (x.fx) x.fx = { ...x.fx, commit: [] };
        }
      }
    };
    walk(n.children);
    if (commit.size) out.push({ t: 'block', kind: 'commit', label: 'after commit', op: n.op, children: [...commit.values()].map(cbStep) });
  }
  return out;
}

export function buildStory(idx, mid) {
  const m = idx.methods.get(mid);
  if (!m) return [];
  const own = new Set([m.owner, ...idx.ancestors(m.owner)]);
  return build(idx, m, { own, depth: 0, seen: new Set([mid]) });
}

export function storySize(nodes) {
  let n = 0;
  for (const x of nodes) n += x.t === 'block' ? 1 + storySize(x.children) : 1 + (x.commit?.length ? 1 : 0);
  return n;
}

// Which lifecycle events a method is registered for (e.g. generate_keys is also
// a before_create callback). Shown as a badge, never auto-expanded.
export function registeredAs(idx, mid) {
  const owner = mid.split('#')[0], name = mid.split('#')[1];
  const out = [];
  for (const [model, cbs] of idx.callbacks) for (const cb of cbs) {
    if (cb.method !== name) continue;
    if (cb.target ? cb.target === mid : (model === owner || (cb.declared_in || '') === owner)) out.push({ event: cb.event, model, if: cb.if, unless: cb.unless, on: cb.on });
  }
  return out;
}
