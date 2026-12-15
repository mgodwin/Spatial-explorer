// Semantic diff between two behavioral-IR indexes.
// Works on IR ops, not text lines: a change is classified by what it does to
// execution paths, contracts, guards, persistence effects, execution contexts,
// failure behavior and multiplicity.

const opKey = (o, ops) => [
  o.k, normLabel(o), o.target || '', o.persist || '', (o.attrs || []).join(','), o.exc || '',
].join('~');

function normLabel(o) {
  if (o.k === 'INPUT') return o.label;
  return (o.label || '').replace(/\s+/g, ' ');
}

function guardText(o, ops) {
  return (o.guard || []).map(([d, br]) => `${ops[d]?.label}:${br}`).join(' / ');
}
function inLoop(o, ops) { return (o.guard || []).some(([d]) => ops[d]?.loop); }
function inTxn(o, ops) { return (o.ctx || []).some((c) => c.startsWith('transaction')); }

// Myers-lite: LCS on keys (methods are small, O(n*m) is fine)
function lcs(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const pairs = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return pairs;
}

export function diffMethod(ma, mb, ia, ib) {
  const A = ma.ops, B = mb.ops;
  const ka = A.map((o) => opKey(o, A)), kb = B.map((o) => opKey(o, B));
  const pairs = lcs(ka, kb);
  const matchedA = new Set(pairs.map((p) => p[0])), matchedB = new Set(pairs.map((p) => p[1]));
  const removed = A.filter((o) => !matchedA.has(o.i));
  const added = B.filter((o) => !matchedB.has(o.i));
  const changes = [];
  const opMap = {}; // head op index -> base op index
  for (const [x, y] of pairs) opMap[y] = x;

  // contract
  const pa = ma.params.map((p) => `${p.kind}:${p.name}`).join(','), pb = mb.params.map((p) => `${p.kind}:${p.name}`).join(',');
  if (pa !== pb) changes.push({ cat: 'contract', what: 'parameters', before: pa, after: pb, sev: 3 });
  const fa = ma.returns.fields, fb = mb.returns.fields;
  const fAdd = fb.filter((f) => !fa.includes(f)), fRem = fa.filter((f) => !fb.includes(f));
  if (fAdd.length || fRem.length) changes.push({ cat: 'contract', what: 'return fields', added: fAdd, removed: fRem, sev: 3 });
  const rka = ma.returns.kinds.join(','), rkb = mb.returns.kinds.join(',');
  if (rka !== rkb) changes.push({ cat: 'contract', what: 'return kinds', before: rka, after: rkb, sev: 2 });
  const retA = A.filter((o) => o.k === 'RETURN').map((o) => o.label), retB = B.filter((o) => o.k === 'RETURN').map((o) => o.label);
  if (retA.join('|') !== retB.join('|') && !changes.some((c) => c.what === 'return fields'))
    changes.push({ cat: 'contract', what: 'returned values', before: retA, after: retB, sev: 2, opsA: A.filter((o) => o.k === 'RETURN').map((o) => o.i), opsB: B.filter((o) => o.k === 'RETURN').map((o) => o.i) });

  // execution paths: calls / spawns
  const callKey = (o) => o.target || o.label;
  const callsA = new Map(A.filter((o) => o.k === 'CALL' || o.k === 'SPAWN').map((o) => [o.k + ':' + callKey(o), o]));
  const callsB = new Map(B.filter((o) => o.k === 'CALL' || o.k === 'SPAWN').map((o) => [o.k + ':' + callKey(o), o]));
  for (const [k, o] of callsB) if (!callsA.has(k)) {
    // sync → async: a removed CALL whose target class/method is now SPAWNed (job or mailer)
    if (o.k === 'SPAWN') {
      const movedFrom = [...callsA.values()].find((x) => x.k === 'CALL' && !callsB.has('CALL:' + callKey(x)) && relatedAsync(x, o, ia, ib));
      changes.push({ cat: 'async', what: movedFrom ? 'moved to background' : 'new async execution path', op: o.i, before: movedFrom?.label, beforeOp: movedFrom?.i, after: o.label, target: o.target, payload: o.payload, sev: 5 });
    } else changes.push({ cat: 'path', what: 'new call', op: o.i, after: o.label, target: o.target, sev: o.unknown ? 1 : 2 });
  }
  for (const [k, o] of callsA) if (!callsB.has(k)) {
    if (o.k === 'CALL' && changes.some((c) => c.beforeOp === o.i)) continue;
    changes.push({ cat: 'path', what: o.k === 'SPAWN' ? 'removed async path' : 'removed call', opBefore: o.i, before: o.label, target: o.target, sev: o.k === 'SPAWN' ? 4 : 2 });
  }

  // same call, different arguments (LCS pairs ignore args, so compare them here)
  for (const [x, y] of pairs) {
    const a = A[x], b = B[y];
    if (a.k !== 'CALL' && a.k !== 'SPAWN') continue;
    const aa = (a.args || []).join(', '), ab = (b.args || []).join(', ');
    if (aa !== ab) changes.push({ cat: a.k === 'SPAWN' ? 'async' : 'path', what: 'changed arguments', op: y, opBefore: x, label: b.label, target: b.target, before: aa, after: ab, sev: a.k === 'SPAWN' ? 3 : (b.unknown ? 2 : 3) });
  }

  // guards
  const dA = A.filter((o) => o.k === 'DECIDE').map((o) => o.cond || o.label), dB = B.filter((o) => o.k === 'DECIDE').map((o) => o.cond || o.label);
  for (const o of B.filter((o) => o.k === 'DECIDE')) if (!dA.includes(o.cond || o.label)) changes.push({ cat: 'guard', what: 'new/changed condition', op: o.i, after: o.label, sev: 3 });
  for (const o of A.filter((o) => o.k === 'DECIDE')) if (!dB.includes(o.cond || o.label)) changes.push({ cat: 'guard', what: 'removed condition', opBefore: o.i, before: o.label, sev: 3 });
  // ops whose guard changed though the op itself survived
  for (const [x, y] of pairs) {
    const ga = guardText(A[x], A), gb = guardText(B[y], B);
    if (ga !== gb && A[x].k !== 'INPUT') changes.push({ cat: 'guard', what: 'now runs under different condition', op: y, before: ga || '(always)', after: gb || '(always)', label: B[y].label, sev: 2 });
    if (inLoop(A[x], A) !== inLoop(B[y], B)) changes.push({ cat: 'multiplicity', what: inLoop(B[y], B) ? 'now repeated per item' : 'no longer repeated', op: y, label: B[y].label, sev: 3 });
    if (inTxn(A[x], A) !== inTxn(B[y], B)) changes.push({ cat: 'transaction', what: inTxn(B[y], B) ? 'moved into transaction' : 'moved out of transaction', op: y, label: B[y].label, sev: 3 });
  }

  // persistence effects
  const wA = A.filter((o) => o.k === 'WRITE' && o.state !== 'ivar'), wB = B.filter((o) => o.k === 'WRITE' && o.state !== 'ivar');
  for (const o of wB) {
    const same = wA.find((x) => x.model === o.model && x.persist === o.persist && (x.attrs || []).join() === (o.attrs || []).join());
    if (same) {
      const va = same.kv || {}, vb = o.kv || {};
      const diffs = Object.keys({ ...va, ...vb }).filter((k) => va[k] !== vb[k]);
      if (diffs.length) changes.push({ cat: 'db', what: 'changed written value', op: o.i, opBefore: same.i, label: o.label, model: o.model, attrs: diffs,
        before: diffs.map((k) => `${k}: ${va[k] ?? '∅'}`).join(', '), after: diffs.map((k) => `${k}: ${vb[k] ?? '∅'}`).join(', '), sev: 4 });
      continue;
    }
    const prev = wA.find((x) => x.model === o.model && !wB.some((y) => y.persist === x.persist && y.model === x.model && (y.attrs || []).join() === (x.attrs || []).join()));
    const ch = { cat: 'db', what: prev ? 'changed write' : 'new write', op: o.i, opBefore: prev?.i, before: prev?.label, after: o.label, model: o.model, attrs: o.attrs, sev: 4 };
    if (prev?.sem && o.sem) {
      if (prev.sem.callbacks && !o.sem.callbacks) ch.lifecycle = 'callbacks no longer run';
      if (!prev.sem.callbacks && o.sem.callbacks) ch.lifecycle = 'callbacks now run';
      if (prev.sem.validations && !o.sem.validations) ch.validations = 'validations no longer run';
      if (!prev.sem.validations && o.sem.validations) ch.validations = 'validations now run';
      if (!!prev.sem.raises !== !!o.sem.raises) ch.failure = o.sem.raises ? 'now raises on failure' : 'no longer raises on failure';
      if (prev.bulk !== o.bulk) ch.multiplicity = o.bulk ? 'now a bulk operation' : 'now per-record';
      if (ch.lifecycle) ch.sev = 5;
      ch.skippedCallbacks = (ib.callbacks.get(o.model) || ia.callbacks.get(o.model) || [])
        .filter((cb) => (prev.lifecycle_events || []).includes(cb.event) && !(o.lifecycle_events || []).includes(cb.event))
        .map((cb) => ({ event: cb.event, method: cb.method, target: cb.target }));
    }
    changes.push(ch);
  }
  for (const o of wA) {
    if (wB.some((x) => x.model === o.model && x.persist === o.persist && (x.attrs || []).join() === (o.attrs || []).join())) continue;
    if (changes.some((c) => c.opBefore === o.i && c.cat === 'db')) continue;
    changes.push({ cat: 'db', what: 'removed write', opBefore: o.i, before: o.label, model: o.model, sev: 4 });
  }
  const rA = A.filter((o) => o.k === 'READ').map((o) => o.label), rB = B.filter((o) => o.k === 'READ').map((o) => o.label);
  for (const o of B.filter((o) => o.k === 'READ')) if (!rA.includes(o.label)) changes.push({ cat: 'db', what: 'new read', op: o.i, after: o.label, sev: 1 });
  for (const o of A.filter((o) => o.k === 'READ')) if (!rB.includes(o.label)) changes.push({ cat: 'db', what: 'removed read', opBefore: o.i, before: o.label, sev: 1 });

  // failure behavior
  const tA = A.filter((o) => o.k === 'THROW').map((o) => o.exc), tB = B.filter((o) => o.k === 'THROW').map((o) => o.exc);
  for (const o of B.filter((o) => o.k === 'THROW')) if (!tA.includes(o.exc)) changes.push({ cat: 'failure', what: 'new raise', op: o.i, after: o.exc, sev: 3 });
  for (const o of A.filter((o) => o.k === 'THROW')) if (!tB.includes(o.exc)) changes.push({ cat: 'failure', what: 'removed raise', opBefore: o.i, before: o.exc, sev: 3 });
  const resA = A.filter((o) => o.region === 'rescue').map((o) => (o.rescues || []).join(',')), resB = B.filter((o) => o.region === 'rescue').map((o) => (o.rescues || []).join(','));
  if (resA.join('|') !== resB.join('|')) changes.push({ cat: 'failure', what: 'rescue handling changed', before: resA, after: resB, sev: 3 });
  const txA = A.filter((o) => o.region === 'transaction').length, txB = B.filter((o) => o.region === 'transaction').length;
  if (txA !== txB) changes.push({ cat: 'transaction', what: txB > txA ? 'transaction boundary added' : 'transaction boundary removed', sev: 4 });

  // collapse per-op transaction/multiplicity moves into one change per region
  for (const cat of ['transaction', 'multiplicity']) {
    const moved = changes.filter((c) => c.cat === cat && c.op != null && c.label);
    if (moved.length > 1) {
      const first = moved[0];
      first.ops = moved.map((c) => c.op);
      first.label = moved.map((c) => c.label).slice(0, 4).join(', ') + (moved.length > 4 ? ` +${moved.length - 4}` : '');
      for (const c of moved.slice(1)) changes.splice(changes.indexOf(c), 1);
    }
  }
  const sev = changes.reduce((s, c) => s + c.sev, 0);
  return {
    id: mb.id, status: 'changed', removed: removed.map((o) => o.i), added: added.map((o) => o.i), opMap, changes, significance: sev,
    contractChanged: changes.some((c) => c.cat === 'contract'),
  };
}

function relatedAsync(callOp, spawnOp, ia, ib) {
  // the background job's perform calls what the synchronous call used to call,
  // or the spawn target lives in the same class as the old call target
  if (!spawnOp.target) return false;
  const job = ib.methods.get(spawnOp.target);
  if (callOp.target && job && job.ops.some((o) => o.target === callOp.target)) return true;
  if (callOp.label && spawnOp.label && callOp.label.split('.')[0] === spawnOp.label.split('.')[0]) return true;
  if (callOp.mail && spawnOp.async === 'deliver_later') return true;
  const tA = (callOp.target || '').split(/[#.]/)[0], tB = (spawnOp.target || '').split(/[#.]/)[0];
  return tA && tA === tB;
}

export function semanticDiff(a, b, changedFiles) {
  const changed = new Set(changedFiles);
  const methods = {};
  const entities = {};
  for (const [id, mb] of b.methods) {
    const ma = a.methods.get(id);
    if (!ma) { methods[id] = { id, status: 'added', significance: 4 + mb.ops.filter((o) => ['SPAWN', 'WRITE', 'EMIT', 'THROW'].includes(o.k)).length, changes: [{ cat: 'path', what: 'new method', sev: 3 }] }; continue; }
    if (!changed.has(mb.file) && !changed.has(ma.file)) continue;
    if (ma.sig === mb.sig && JSON.stringify(ma.params) === JSON.stringify(mb.params) && JSON.stringify(ma.returns) === JSON.stringify(mb.returns)) {
      // same behavior, maybe moved lines
      if (ma.loc[0] !== mb.loc[0] || ma.file !== mb.file) methods[id] = { id, status: 'moved', significance: 0, changes: [] };
      continue;
    }
    const d = diffMethod(ma, mb, a, b);
    if (d.changes.length || d.added.length || d.removed.length) methods[id] = d;
  }
  for (const [id, ma] of a.methods) if (!b.methods.has(id)) methods[id] = { id, status: 'removed', significance: 4, changes: [{ cat: 'path', what: 'method removed', sev: 3 }] };
  for (const [id] of b.entities) if (!a.entities.has(id)) entities[id] = 'added';
  for (const [id] of a.entities) if (!b.entities.has(id)) entities[id] = 'removed';

  // Writes that moved across an async boundary: compare lifecycle semantics of the
  // removed write with the write that now happens inside the spawned job.
  for (const d of Object.values(methods)) {
    for (const ch of d.changes || []) {
      if (ch.cat !== 'async' || !ch.target) continue;
      const job = b.methods.get(ch.target);
      const ma = a.methods.get(d.id);
      if (!job || !ma) continue;
      for (const rem of (d.changes || []).filter((c) => c.cat === 'db' && c.what === 'removed write')) {
        const before = ma.ops[rem.opBefore];
        const after = job.ops.find((o) => o.k === 'WRITE' && o.model === before.model && (o.attrs || []).some((x) => (before.attrs || []).includes(x)));
        if (!after) continue;
        rem.what = 'write moved into background job';
        rem.after = `${job.id}: ${after.label}`;
        rem.movedTo = { method: job.id, op: after.i };
        rem.sev = 5;
        if (before.sem?.callbacks && !after.sem?.callbacks) {
          rem.lifecycle = 'callbacks no longer run';
          rem.skippedCallbacks = (b.callbacks.get(before.model) || []).filter((cb) => (before.lifecycle_events || []).includes(cb.event))
            .map((cb) => ({ event: cb.event, method: cb.method, target: cb.target }));
        }
        if (before.sem?.validations && !after.sem?.validations) rem.validations = 'validations no longer run';
        if (!!before.bulk !== !!after.bulk) rem.multiplicity = after.bulk ? 'now a bulk (relation) operation' : 'now per-record';
        d.significance += 4;
      }
    }
  }

  // callbacks and associations changed at the class level
  const classChanges = {};
  for (const [id, eb] of b.entities) {
    const ea = a.entities.get(id);
    if (!ea) continue;
    // effective callbacks, including those contributed by concerns and superclasses
    const cbA = (a.callbacks.get(id) || []).map((c) => `${c.event}:${c.method}`), cbB = (b.callbacks.get(id) || []).map((c) => `${c.event}:${c.method}`);
    const asA = ea.rails.associations.map((c) => `${c.kind}:${c.name}`), asB = eb.rails.associations.map((c) => `${c.kind}:${c.name}`);
    const ch = [];
    for (const c of cbB) if (!cbA.includes(c)) {
      const cb = (b.callbacks.get(id) || []).find((x) => `${x.event}:${x.method}` === c);
      ch.push({ cat: 'lifecycle', what: 'callback added', after: c, target: cb?.target, declared_in: cb?.declared_in, sev: 4 });
    }
    for (const c of cbA) if (!cbB.includes(c)) ch.push({ cat: 'lifecycle', what: 'callback removed', before: c, sev: 4 });
    for (const c of asB) if (!asA.includes(c)) ch.push({ cat: 'dependency', what: 'association added', after: c, sev: 2 });
    for (const c of asA) if (!asB.includes(c)) ch.push({ cat: 'dependency', what: 'association removed', before: c, sev: 2 });
    const incA = ea.includes || [], incB = eb.includes || [];
    const incAdd = incB.filter((x) => !incA.includes(x)), incRem = incA.filter((x) => !incB.includes(x));
    if (incAdd.length || incRem.length) ch.push({ cat: 'dependency', what: 'mixins changed', added: incAdd, removed: incRem, sev: 3 });
    if (ch.length) classChanges[id] = ch;
  }

  // Unchanged consumers that may be affected: callers of methods whose contract changed,
  // and writers of models whose callbacks changed.
  const affected = {};
  for (const d of Object.values(methods)) {
    if (!(d.contractChanged || d.status === 'removed')) continue;
    for (const c of b.callers.get(d.id) || a.callers.get(d.id) || []) {
      if ((methods[c.from] && methods[c.from].status !== 'moved') || c.from.endsWith('::lifecycle')) continue;
      (affected[c.from] ||= []).push({ because: d.id, reason: d.status === 'removed' ? 'calls a removed method' : 'calls a method whose contract changed' });
    }
  }
  for (const [cls, ch] of Object.entries(classChanges)) {
    if (!ch.some((c) => c.cat === 'lifecycle')) continue;
    for (const m of b.data.methods) {
      if (methods[m.id] && methods[m.id].status !== 'moved') continue;
      if (m.ops.some((o) => o.k === 'WRITE' && o.model === cls && o.sem?.callbacks)) (affected[m.id] ||= []).push({ because: cls, reason: 'persists a model whose callbacks changed' });
    }
  }

  // one more hop: unchanged callers of affected methods (e.g. a service calling a model
  // method whose persistence now triggers a new callback)
  for (const [id, rs] of Object.entries({ ...affected })) {
    if (rs.some((r) => r.transitive)) continue;
    for (const c of b.callers.get(id) || []) {
      if (affected[c.from] || (methods[c.from] && methods[c.from].status !== 'moved') || c.from.endsWith('::lifecycle')) continue;
      (affected[c.from] ||= []).push({ because: id, reason: `calls ${id}, which is affected`, transitive: true });
    }
  }

  return {
    base: a.sha, head: b.sha, files: changedFiles, methods, entities, classChanges, affected,
    summary: summarize(methods, classChanges, affected),
  };
}

function summarize(methods, classChanges, affected) {
  const cats = {};
  for (const d of Object.values(methods)) for (const c of d.changes || []) cats[c.cat] = (cats[c.cat] || 0) + 1;
  for (const ch of Object.values(classChanges)) for (const c of ch) cats[c.cat] = (cats[c.cat] || 0) + 1;
  const top = Object.values(methods).filter((d) => d.status !== 'moved').sort((x, y) => y.significance - x.significance).slice(0, 12).map((d) => d.id);
  return { categories: cats, top, affected: Object.keys(affected).length, changedMethods: Object.values(methods).filter((d) => d.status !== 'moved').length };
}
