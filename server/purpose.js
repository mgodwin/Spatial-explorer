// "What it does": a deterministic, plain-language reading of a method, built only
// from the IR and its story. No LLM. It answers three questions a reader asks first:
//   - what does it act on?   (inputs, and the names they are bound to)
//   - what are its steps?    (helper names, read as phrases)
//   - what does each step change or start? (written attribute = value, later jobs)
// Types that come only from naming conventions are marked as guesses.

const words = (s) => String(s || '')
  .replace(/^@+/, '').replace(/[!?]$/, '')
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase().trim();

const shortName = (id) => String(id).split('::').pop().replace(/#.*/, '');

// "@source_account.id" -> "source account"; "migration.account" -> "migration's account"
function phrase(expr) {
  let s = String(expr || '').trim();
  s = s.replace(/\.(id|to_s|to_i)\b/g, '');
  const parts = s.split('.');
  if (parts.length === 1) return words(parts[0]);
  if (parts.length === 2 && /^[@a-z_][\w]*$/.test(parts[0]) && /^\w+[!?]?$/.test(parts[1])) return `${words(parts[0])}'s ${words(parts[1])}`;
  return s.length > 40 ? s.slice(0, 38) + '…' : s;
}

// Guess the model a variable name refers to: exact (account -> Account) or by suffix
// (migration -> AccountMigration). Only unambiguous matches count.
function modelIndex(idx) {
  if (idx._modelNames) return idx._modelNames;
  const byWord = new Map();
  for (const e of idx.entities.values()) {
    if (e.lane !== 'model') continue;
    const snake = e.id.split('::').pop().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    (byWord.get(snake) || byWord.set(snake, []).get(snake)).push(e.id);
  }
  return (idx._modelNames = byWord);
}
function guessType(idx, name) {
  const n = String(name || '').replace(/^@+/, '').replace(/_ids?$/, '').replace(/^(source|target|old|new|current|other|parent|original)_/, '');
  const M = modelIndex(idx);
  const exact = (k) => {
    const ids = M.get(k) || [];
    const top = ids.filter((id) => !id.includes('::'));
    return top.length === 1 ? top[0] : null;
  };
  const sing = n.endsWith('ies') ? n.slice(0, -3) + 'y' : n.endsWith('s') ? n.slice(0, -1) : null;
  const t = (sing && exact(sing)) || exact(n);
  if (t) return { type: t, guess: 'name', many: !!(sing && !exact(n)) };
  const hits = [];
  for (const [k, ids] of M) if (k.endsWith('_' + n)) hits.push(...ids.filter((id) => !id.includes('::')));
  return hits.length === 1 ? { type: hits[0], guess: 'name' } : null;
}

// "@target_account.local? && @source_account.local?" -> "target account local and source account local"
export function question(label) {
  let c = String(label || '').replace(/^(if|unless|elsif|while|until)\s+/, '').trim();
  c = c.replace(/\.(nil|blank)\?/g, ' missing').replace(/\.(present|any)\?/g, ' present').replace(/\.empty\?/g, ' empty')
    .replace(/\.(\w+)\?/g, ' $1').replace(/&&|\band\b/g, ' and ').replace(/\|\||\bor\b/g, ' or ').replace(/!\s*/g, 'not ')
    .replace(/@/g, '').replace(/\.(\w+)/g, "'s $1").replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return c.length > 70 ? c.slice(0, 68) + '…' : c;
}

function opAt(idx, src) {
  const m = /^(.*):(\d+)$/.exec(src || '');
  if (!m) return null;
  return idx.methods.get(m[1])?.ops?.[+m[2]] || null;
}

// The effect a step has, as { kind, text } or null when it only computes.
function effectOf(idx, n) {
  if (n.t !== 'step') return null;
  const op = opAt(idx, n.src);
  if (n.kind === 'write') {
    const recv = phrase(String(n.text).replace(/\.(update|save|create|destroy|delete|insert|upsert|touch|increment|decrement)\w*[!?]?$/, ''));
    const verb = /destroy|delete/.test(n.text) ? 'deletes' : /upsert/.test(n.text) ? 'upserts' : /create|insert|new/.test(n.text) ? 'creates' : 'sets';
    const kv = (op?.args || []).filter((a) => /^\w+:\s/.test(a) && !/^(unique_by|on_duplicate|returning|validate|record_timestamps|update_only):/.test(a)).map((a) => {
      const [k, ...v] = a.split(':');
      return `${words(k)} → ${phrase(v.join(':'))}`;
    });
    if (verb === 'sets' && kv.length) return { kind: 'write', text: `${recv}: ${kv.slice(0, 2).join(', ')}${kv.length > 2 ? ` +${kv.length - 2}` : ''}` };
    return { kind: 'write', text: `${verb} ${recv}${n.sub && verb === 'sets' ? ` (${words(n.sub)})` : ''}` };
  }
  if (n.kind === 'spawn') {
    const job = words(shortName(n.target || n.text).replace(/(Worker|Job)$/, ''));
    const args = String(n.sub || '').split(/,\s*/).filter(Boolean).map(phrase);
    return { kind: 'spawn', text: `later: ${job}${args.length ? ` (${[...new Set(args)].join(', ')})` : ''}`, target: n.target };
  }
  if (n.kind === 'external') return { kind: 'external', text: `calls ${words(n.text)}` };
  return null;
}

function effectsIn(idx, nodes, out = []) {
  for (const n of nodes || []) {
    const e = effectOf(idx, n);
    if (e) out.push(e);
    if (n.children) effectsIn(idx, n.children, out);
  }
  return out.filter((e, i) => out.findIndex((x) => x.text === e.text) === i);
}

export function purpose(idx, mid) {
  const m = idx.methods.get(mid);
  if (!m) return null;
  const story = idx.story(mid) || [];

  // inputs and the names derived from them (@source_account = migration.account)
  const aliases = [];
  const seen = new Set();
  const scan = (meth) => {
    for (const o of meth?.ops || []) {
      if (o.k !== 'WRITE' || o.state !== 'ivar' || !o.expr) continue;
      const rhs = o.expr.split(/\s*\|\|?=\s*|\s*=\s*/).slice(1).join('=').trim();
      const name = o.field.replace(/^@/, '');
      if (!rhs || seen.has(name) || rhs === name || /[{}]/.test(rhs) || rhs.length > 40) continue;
      seen.add(name);
      let t = null;
      const am = /^(\w+)\.(\w+)$/.exec(rhs);
      const pp = am && (meth.params || []).find((x) => x.name === am[1] && x.type);
      if (pp) {
        const a = (idx.entities.get(pp.type)?.rails?.associations || []).find((x) => x.name === am[2]);
        if (a) t = { type: a.class_name || a.name.replace(/(^|_)(\w)/g, (_, __, c) => c.toUpperCase()), guess: 'callers' };
      }
      // Model.find(...) / Model.new(...) / Model.find_by(...) states the type outright
      const fm = !t && /^([A-Z][\w:]*)\.(find|find_by!?|find_or_create_by!?|new|create!?|where\b[^.]*\.first!?)\b/.exec(rhs);
      if (fm && idx.entities.has(fm[1])) t = { type: fm[1], guess: 'callers' };
      aliases.push({ name: words(name), from: phrase(rhs), ...(t || guessType(idx, name) || {}) });
    }
  };
  scan(m);
  if (/#call$|#perform$/.test(mid)) scan(idx.methods.get(mid.replace(/#\w+$/, '#initialize')));
  const inputs = (m.params || []).map((p) => ({ name: words(p.name), ...(p.type ? { type: p.type, guess: 'callers', callers: p.type_from } : guessType(idx, p.name) || {}) }));

  // steps: each top-level helper block becomes a named step with its effects;
  // direct effects in the method body are steps of their own.
  const steps = [];
  for (const n of story) {
    if (n.t === 'block' && n.kind === 'helper') {
      const fx = effectsIn(idx, n.children);
      steps.push({ name: words(String(n.target || n.label).replace(/.*#/, '')), target: n.target, effects: fx });
    } else if (n.t === 'step' && n.via && n.via !== mid) {
      const e = effectOf(idx, n);
      const name = words(n.via.replace(/.*#/, ''));
      const last = steps[steps.length - 1];
      if (last && last.target === n.via) { if (e) last.effects.push(e); }
      else steps.push({ name, target: n.via, effects: e ? [e] : [] });
    } else if (n.t === 'block' && n.kind === 'if' && n.dec != null) {
      const yes = !/^unless\b/.test(n.label || '');
      let dstep = steps.find((x) => x.dec === n.dec);
      if (!dstep) steps.push(dstep = { name: null, dec: n.dec, question: question(n.label) + '?', branches: [], effects: [] });
      const items = [];
      for (const c of n.children || []) {
        if (c.t === 'block' && c.kind === 'helper') items.push(words(String(c.target || c.label).replace(/.*#/, '')));
        else { const e = effectOf(idx, c); if (e) items.push(e.text); else if (c.children) for (const e2 of effectsIn(idx, c.children)) items.push(e2.text); }
      }
      dstep.branches.push({ when: yes ? 'yes' : 'no', items: [...new Set(items)].slice(0, 4), more: Math.max(0, new Set(items).size - 4) });
      dstep.effects.push(...effectsIn(idx, n.children));
    } else if (n.t === 'block') {
      const fx = effectsIn(idx, n.children);
      const prev = steps[steps.length - 1];
      if (prev && n.label && words(n.label) === prev.name) { prev.effects.push(...fx); continue; }
      if (fx.length) steps.push({ name: n.kind === 'txn' ? 'in one transaction' : words(String(n.label || n.kind).replace(/^for each for each/, 'for each')), region: n.kind, effects: fx });
    } else {
      const e = effectOf(idx, n);
      if (!e) continue;
      const last = steps[steps.length - 1];
      if (last && last.name === null) last.effects.push(e); else steps.push({ name: null, effects: [e] });
    }
  }

  // headline: the verb from the class or method name, acting on the main input
  const owner = shortName(m.owner || mid);
  const meth = mid.replace(/.*#/, '');
  const verb = /^(call|perform|run|execute|process)$/.test(meth)
    ? words(owner.replace(/(Service|Worker|Job|Command|Interactor|Operation)$/, ''))
    : words(meth);
  for (const i of inputs) i.name = i.name.replace(/ ids?$/, (m) => (m.endsWith('s') ? 's' : ''));
  const subj = inputs[0] || aliases[0];
  const headline = subj ? `${verb} · ${subj.name}` : verb;

  return { headline, inputs, aliases, steps: steps.slice(0, 8), more: Math.max(0, steps.length - 8) };
}
