// Method panes: a method read as an interface card plus pseudocode.
//
// The pane is the "editor-like, but above source" view of one method. The interface
// card says what goes in (parameters and object state the method reads), what comes
// out, and who starts it. The body is pseudocode built from the method's own IR ops:
// conditions with their steps indented, loops, transactions, and one row per thing the
// method does. Own helpers are not inlined; each is one row that opens its own pane.
//
// Guiding rule (Mark, Dec 17): every row must say more than the code it stands for, or
// be higher level. So lookups at the top move into the interface, repeated calls fold
// into one row, and runs of small sibling helpers merge into one step.
//
// Everything here is deterministic. Claude may then rewrite row labels in plain words
// (relabel) and answer "why does this line exist" with git history (why). Both run only
// when asked, are cached on disk, and never add or remove rows.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { frameOf } from './story.js';
import { cachedPrimerText } from './primer.js';

const MODEL = process.env.EXPLAIN_MODEL || 'claude-opus-5-5';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const VERSION = 'p1';

const ownerOf = (t) => t.replace(/[#.][^#.]+$/, '');
const nameOf = (t) => t.slice(ownerOf(t).length + 1);
const short = (t) => { const o = ownerOf(t).split('::').pop(); return o + t.slice(ownerOf(t).length); };
const shortModel = (s) => (s || '').split('::').pop();
const clip = (s, n = 60) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const human = (name) => { const s = name.replace(/[!?=]$/, '').replace(/_/g, ' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const linesOf = (o) => (o?.loc ? [o.loc[0], o.loc[2]] : null);
const span = (a, b) => (!a ? b : !b ? a : [Math.min(a[0], b[0]), Math.max(a[1], b[1])]);
const uniq = (a) => [...new Set(a)];

// What a callee changes, as short tags (records written, jobs started, external systems).
function effectTags(idx, target) {
  const m = idx.methods.get(target);
  if (!m) return { tags: [], any: false };
  const sum = idx.summary(target);
  const ops = [...m.ops, ...sum.writes, ...sum.spawns, ...sum.external, ...sum.emits];
  const writes = [], jobs = [], ext = [];
  for (const o of ops) {
    if (o.k === 'WRITE' && o.state !== 'ivar' && o.model) writes.push(shortModel(o.model));
    else if (o.k === 'SPAWN') jobs.push(o.target ? shortModel(ownerOf(o.target)) : clip(o.label, 24));
    else if (o.k === 'CALL' && o.external) ext.push(o.external);
  }
  const tags = [
    ...uniq(writes).slice(0, 2).map((t) => ({ t, kind: 'record' })),
    ...uniq(jobs).slice(0, 1).map((t) => ({ t, kind: 'job' })),
    ...uniq(ext).slice(0, 1).map((t) => ({ t, kind: 'external' })),
  ];
  const any = tags.length > 0 || sum.calls.length > 0 || sum.throws.length > 0 || m.ops.some((o) => o.k === 'THROW' || (o.k === 'CALL' && o.target && !o.target.startsWith(m.owner) && idx.methods.has(o.target)));
  return { tags, any };
}

function isJob(idx, m) {
  const anc = [m.owner, ...idx.ancestors(m.owner)];
  return m.name === 'perform' && (anc.some((a) => /Sidekiq::(Worker|Job)|ActiveJob::Base|ApplicationJob/.test(a)) || /app\/(workers|jobs)\//.test(m.file));
}

// one IR op -> zero or one row
function rowFor(idx, m, own, o) {
  const lines = linesOf(o);
  switch (o.k) {
    case 'READ':
      if (o.attr_read || o.assoc || o.lazy) return null;
      return { k: 'read', text: `Look up ${shortModel(o.model || o.label)}`, model: shortModel(o.model || ''), code: clip(o.label, 50), lines, op: o.i };
    case 'WRITE': {
      if (o.state === 'ivar') return null;
      const p = o.persist || '';
      const verb = /^(create!?|new|build|insert!?|find_or_create_by!?|first_or_create!?|upsert)/.test(p) ? 'Create' : /^(destroy|delete|discard)/.test(p) ? 'Delete' : /^(update|save|touch|increment|decrement|toggle)/.test(p) ? 'Update' : 'Write';
      const model = shortModel(o.model || '');
      const recv = String(o.label || '').split('.')[0];
      return { k: 'write', text: model ? `${verb} ${model}` : `${verb === 'Write' ? 'Save' : verb} ${clip(recv, 30)}`, tags: model ? [{ t: model, kind: 'record' }] : [], bulk: !!o.bulk, code: clip(o.label, 50), lines, op: o.i };
    }
    case 'SPAWN':
      return { k: 'spawn', text: `Start ${o.target ? short(o.target) : clip(o.label, 40)} later`, target: o.target || null, tags: [{ t: o.target ? shortModel(ownerOf(o.target)) : 'job', kind: 'job' }], lines, op: o.i };
    case 'EMIT':
      return { k: 'emit', text: `Announce ${o.event || clip(o.label, 40)}`, lines, op: o.i };
    case 'THROW':
      return { k: 'throw', text: `Raise ${shortModel(o.exc)}`, lines, op: o.i };
    case 'RETURN':
      return { k: 'return', text: o.fields?.length ? `{ ${o.fields.join(', ')} }` : clip(o.label, 40), explicit: !!o.explicit, lines, op: o.i };
    case 'CALL': {
      if (o.external) return { k: 'ext', text: `Call ${o.external}`, tags: [{ t: o.external, kind: 'external' }], code: clip(o.label, 50), lines, op: o.i };
      if (o.mail) return { k: 'ext', text: 'Send an email', target: o.target || null, tags: [{ t: 'email', kind: 'external' }], lines, op: o.i };
      if (o.target && o.target !== m.id && idx.methods.has(o.target)) {
        const fx = effectTags(idx, o.target);
        if (own.has(ownerOf(o.target))) {
          if (!fx.any && !idx.methods.get(o.target).ops.some((x) => x.k === 'CALL' && x.unknown && !x.framework)) return null;
          return { k: 'helper', text: human(nameOf(o.target)), target: o.target, tags: fx.tags, code: clip(o.label, 50), lines, op: o.i };
        }
        if (!fx.any) return null; // predicates, readers, constructors: plumbing
        return { k: 'call', text: short(o.target), target: o.target, tags: fx.tags, code: clip(o.label, 50), lines, op: o.i };
      }
      // unresolved calls stay visible: as a row when they look like actions (bang, arguments),
      // otherwise counted in the pane footer and shown in the code view
      if (o.unknown && !o.framework && !o.opaque && !o.attr_read) {
        const nm = o.name || String(o.label || '').split('.').pop();
        if (/[?=]$/.test(nm) || /^[-+*\/%<>=!\[]/.test(nm)) return null;
        if (/!$/.test(nm) || (o.args || []).length) return { k: 'unknown', text: clip(o.label, 50), code: clip(o.label, 50), lines, op: o.i };
        return { k: 'hidden', lines, op: o.i };
      }
      return null;
    }
    default: return null;
  }
}

function tree(idx, m) {
  const own = new Set([m.owner, ...idx.ancestors(m.owner)]);
  const ops = m.ops;
  const root = { children: [] };
  const stack = [{ id: null, node: root }];
  for (const o of ops) {
    const r = rowFor(idx, m, own, o);
    if (!r) continue;
    if (r.k === 'hidden') { root.hidden = (root.hidden || 0) + 1; continue; }
    // blocks passed to a method (with_idempotency do ... end) are not decisions
    const F = frameOf(o, ops).filter((f) => f.kind !== 'within' && !(f.kind === 'if' && f.br === 'block'));
    let k = 0;
    while (k < F.length && k + 1 < stack.length && stack[k + 1].id === F[k].id) k++;
    stack.length = k + 1;
    for (const f of F.slice(k)) {
      const dec = ops[f.op];
      const b = { k: f.kind, cond: f.label, dec: f.kind === 'if' ? f.op : undefined, br: f.br, lines: linesOf(dec), op: f.op, children: [] };
      if (f.kind === 'loop') b.cond = f.label;
      if (f.kind === 'rescue') b.cond = f.label;
      stack[stack.length - 1].node.children.push(b);
      stack.push({ id: f.id, node: b });
    }
    stack[stack.length - 1].node.children.push(r);
  }
  root.children.hidden = root.hidden || 0;
  return root.children;
}

function compress(nodes, depth = 0) {
  let out = [];
  for (let n of nodes) {
    if (n.children) {
      n.children = compress(n.children, depth + 1);
      if (!n.children.length) continue;
      const leaves = n.children.every((c) => c.k === 'return' || c.k === 'throw');
      if (n.k === 'if' && leaves) {
        const last = n.children[n.children.length - 1];
        n = { k: 'guard', text: last.k === 'throw' ? `${last.text} if` : 'Stop early if', cond: n.cond.replace(/^(if|unless)\s+/, (x) => (x.trim() === 'unless' ? 'not ' : '')), lines: span(n.lines, last.lines), op: n.op };
      }
    }
    // implicit tail returns are part of the interface, not a step
    if (n.k === 'return' && !n.explicit) continue;
    if (n.k === 'return' && depth === 0) continue;
    out.push(n);
  }
  // if / else pairs
  for (let i = 1; i < out.length; i++) {
    const a = out[i - 1], b = out[i];
    if (a.k === 'if' && b.k === 'if' && a.dec != null && a.dec === b.dec && b.br === 'else') { b.k = 'else'; b.cond = ''; }
  }
  // the "if" label without the keyword, so the row reads "If <cond>"
  for (const n of out) if (n.k === 'if') {
    if (/^unless /.test(n.cond)) { n.neg = true; n.cond = n.cond.replace(/^unless /, ''); } else n.cond = n.cond.replace(/^(if|elsif|when|case|while|until) /, '');
  }
  // fold repeats: the same call / read / unknown twice in a row is one row
  const folded = [];
  for (const n of out) {
    const p = folded[folded.length - 1];
    if (p && !n.children && !p.children && n.k === p.k && (n.target ? n.target === p.target : n.k === 'read' ? n.model === p.model : n.k === 'unknown')) {
      p.times = (p.times || 1) + 1; p.lines = span(p.lines, n.lines);
      if (n.k === 'unknown') p.more = (p.more || []).concat(n.text);
      continue;
    }
    folded.push(n);
  }
  out = folded;
  // three or more small sibling helpers in a row are one step at this level
  const grouped = [];
  let run = [];
  const flush = () => {
    if (run.length >= 3) grouped.push({ k: 'group', text: run.map((r, i) => (i ? r.text.charAt(0).toLowerCase() + r.text.slice(1) : r.text)).join(', '), items: run.map((r) => ({ text: r.text, target: r.target, lines: r.lines, tags: r.tags })), tags: uniq(run.flatMap((r) => (r.tags || []).map((t) => JSON.stringify(t)))).slice(0, 3).map((t) => JSON.parse(t)), lines: run.reduce((a, r) => span(a, r.lines), null) });
    else grouped.push(...run);
    run = [];
  };
  // (a helper that takes a block spans several lines and wraps what follows: not groupable)
  for (const n of out) { if (n.k === 'helper' && !n.times && (!n.lines || n.lines[0] === n.lines[1])) run.push(n); else { flush(); grouped.push(n); } }
  flush();
  return grouped;
}

function assignIds(nodes, prefix = '') {
  nodes.forEach((n, i) => { n.id = prefix + i; if (n.children) assignIds(n.children, `${n.id}.`); });
}

export function buildPane(idx, id) {
  const m = idx.methods.get(id);
  if (!m) return null;
  const full = idx.methodFull(id);
  const t = tree(idx, m);
  const hidden = t.hidden;
  let rows = compress(t);

  // lookups before anything else happens belong to the interface ("finds both accounts")
  const looks = [];
  while (rows[0]?.k === 'read') looks.push(rows.shift());
  // a rescue around the whole method is part of its contract (e.g. "stops quietly if not found")
  const region = m.ops.find((o) => o.k === 'REGION' && o.region === 'rescue' && o.loc && m.loc && o.loc[0] === m.loc[0] && o.loc[2] === m.loc[2]);
  const outer = [];
  rows = rows.filter((r) => {
    if (r.k === 'rescue' && region && r.op === region.i) { outer.push(r); return false; }
    return true;
  });
  assignIds(rows);

  // object state the method reads before (or without) setting it
  const set = new Set(), reads = [];
  for (const o of m.ops) {
    if (o.k === 'WRITE' && o.state === 'ivar') { const v = (o.label.match(/@\w+/) || [])[0]; if (v) set.add(v); continue; }
    for (const v of [o.label, o.expr, ...(o.args || [])].join(' ').match(/@\w+\b(?!…)/g) || []) if (!set.has(v) && !reads.includes(v)) reads.push(v);
  }
  const tail = [...m.ops].reverse().find((o) => o.k === 'RETURN' && !(o.guard || []).length);
  const job = isJob(idx, m);
  const callers = full.callers || [];
  const tl = tail ? String(tail.label || '') : '';
  const out = job ? 'nothing' : m.returns?.fields?.length ? `{ ${m.returns.fields.join(', ')} }` : tail ? (/^[a-z_@][\w@.]*[!?]$|\(/.test(tl) ? `result of ${clip(tl, 40)}` : clip(tl, 50)) : (m.returns?.kinds || []).join(' or ') || 'nothing';
  const notes = [];
  if (job) notes.push('runs as a background job');
  for (const r of outer) {
    const ret = r.children.find((c) => c.k === 'return');
    notes.push(`${ret ? `returns ${ret.text}` : 'handles it'} on ${shortModel(r.cond)}`);
  }
  const iface = {
    id: m.id, name: short(m.id), file: m.file, lines: m.loc ? [m.loc[0], m.loc[2]] : null,
    params: (m.params || []).map((p) => p.name + (p.kind === 'opt' || p.kind === 'key' ? '?' : '')),
    reads, looks: looks.map((l) => `${l.model || l.text}${l.times > 1 ? ` ×${l.times}` : ''}`),
    out, notes,
    callers: uniq(callers.map((c) => ownerOf(c.from).split('::').slice(-2).join('::'))).slice(0, 3),
    callerCount: uniq(callers.map((c) => c.from)).length,
    queued: callers.length > 0 && callers.every((c) => c.k === 'SPAWN'),
  };
  return { iface, rows, hidden, sha: idx.sha };
}

// ---------------------------------------------------------------- Claude layer

let client = null, lastErr = '';
async function getClient() {
  if (client) return client;
  try { const { default: Anthropic } = await import('@anthropic-ai/sdk'); client = new Anthropic(); } catch (e) { lastErr = String(e?.message || e); }
  return client;
}
async function ask(system, user, schema, maxTokens = 2500) {
  const c = await getClient();
  if (!c) return { error: /Cannot find (package|module)/.test(lastErr) ? 'no-sdk' : 'no-credentials', detail: lastErr.slice(0, 300) };
  let res;
  try {
    res = await c.messages.create({ model: MODEL, max_tokens: maxTokens, output_config: { effort: 'low', format: { type: 'json_schema', schema } }, system, messages: [{ role: 'user', content: user }] });
  } catch (e) {
    const status = e?.status;
    if (status === 401) client = null;
    const authy = status === 401 || /authentication method|credential|profile/i.test(String(e?.message));
    return { error: authy ? 'no-credentials' : `api error ${status || ''}`.trim(), detail: String(e?.message || e).slice(0, 300) };
  }
  if (res.stop_reason === 'refusal') return { error: 'refused' };
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return { ...JSON.parse(text), model: res.model, usage: { in: res.usage.input_tokens, out: res.usage.output_tokens } }; } catch { return { error: 'unparseable answer' }; }
}

function numbered(file, from = 1, to = 1e9) {
  try { return fs.readFileSync(file, 'utf8').split('\n').slice(from - 1, to).map((l, i) => `${String(from + i).padStart(4)}  ${l}`).join('\n'); } catch { return ''; }
}
function flat(rows, out = []) {
  for (const r of rows) {
    out.push({ id: r.id, kind: r.k, text: r.k === 'if' ? `If ${r.neg ? 'not ' : ''}${r.cond}` : r.k === 'else' ? 'Otherwise' : r.k === 'loop' ? `For each: ${r.cond}` : r.k === 'guard' ? `${r.text} ${r.cond}` : r.text, lines: r.lines, ...(r.items ? { items: r.items.map((x) => x.text) } : {}), ...(r.times ? { times: r.times } : {}) });
    if (r.children) flat(r.children, out);
  }
  return out;
}
function cacheFile(kind, repo, key) { return path.join(ROOT, '.cache', kind, repo, `${key}.json`); }
function readCache(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function writeCache(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); }

const LABEL_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'out', 'rows'],
  properties: {
    summary: { type: 'string', description: 'One or two sentences: what this method accomplishes in the product, for someone new to the codebase. No identifiers.' },
    out: { type: 'string', description: 'What comes back, in at most 8 plain words (e.g. "number of followers moved"). "nothing" if nothing useful.' },
    rows: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'text', 'qual'],
        properties: {
          id: { type: 'string' },
          text: { type: 'string', description: 'For a step: what it does, imperative, 2 to 7 words, plain product language ("Move followers directly"). For a condition (kind if): the condition alone in plain words, no "if" ("both accounts are on this server"). For kind else: "". For a loop: what it goes through ("each local follower"). For a group: one higher-level step covering all its items ("Carry over notes, blocks and mutes").' },
          qual: { type: 'string', description: 'Optional short qualifier, at most 8 words, only when it adds something the text does not ("later, one job each"). Otherwise "".' },
        },
      },
    },
  },
};
const LABEL_SYSTEM = `You rewrite the rows of a pseudocode view of one method so an engineer new to this codebase can read it faster than the source.
The rows were derived from static analysis; keep every row id, never add or drop rows, never invent behavior.
Each row must say more than the code it stands for or be higher level: use product terms (accounts, followers, posts) instead of identifiers, and say what a step achieves rather than restating a method name.
Use only what the source supports.`;

export async function relabel(idx, repo, repoRoot, id, { generate = false } = {}) {
  const pane = buildPane(idx, id);
  if (!pane) return { error: 'unknown method' };
  const m = idx.methods.get(id);
  const rows = flat(pane.rows);
  const src = numbered(path.join(repoRoot, m.file), 1, 260);
  const helpers = uniq(rows.length ? pane.rows.flatMap(function walk(r) { return [r.target, ...(r.items || []).map((x) => x.target), ...(r.children || []).flatMap(walk)]; }).filter(Boolean) : []).slice(0, 6);
  const extra = helpers.map((h) => { const d = idx.methods.get(h); return d && d.file !== m.file && d.loc ? `<callee id="${h}" file="${d.file}">\n${numbered(path.join(repoRoot, d.file), d.loc[0], d.loc[2])}\n</callee>` : ''; }).join('\n');
  const material = `${cachedPrimerText(idx, repo, repoRoot)}\n<source file="${m.file}">\n${src}\n</source>\n${extra}\n<interface>${JSON.stringify(pane.iface)}</interface>\n<rows>${JSON.stringify(rows)}</rows>`;
  const key = crypto.createHash('sha256').update(`${MODEL}|${VERSION}|${id}|${material}`).digest('hex').slice(0, 20);
  const f = cacheFile('pane', repo, `${id.replace(/[^\w]+/g, '_')}.${key}`);
  const hit = readCache(f);
  if (hit) return { ...hit, cached: true };
  if (!generate) return { missing: true };
  const out = await ask(LABEL_SYSTEM, `${material}\n\nRewrite the rows of ${id}.`, LABEL_SCHEMA);
  if (out.error) return out;
  const known = new Set(rows.map((r) => r.id));
  out.rows = (out.rows || []).filter((r) => known.has(r.id));
  writeCache(f, out);
  return out;
}

// ---------------------------------------------------------------- why + history

function findRow(rows, rid) {
  for (const r of rows) { if (r.id === rid) return r; if (r.children) { const x = findRow(r.children, rid); if (x) return x; } }
  return null;
}

// Commits that shaped these lines, newest first, with formatting-only commits dropped.
export function lineHistory(repoRoot, file, a, b, rev = 'HEAD') {
  let txt = '';
  try {
    txt = execFileSync('git', ['-C', repoRoot, 'log', rev === 'WORKTREE' ? 'HEAD' : rev, '--no-patch', '--format=%x1e%h%x1f%ad%x1f%an%x1f%s%x1f%b', '--date=short', `-L${a},${b}:${file}`], { encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 26 });
  } catch (e) { return { error: String(e.message || e).slice(0, 200), commits: [] }; }
  const commits = txt.split('\x1e').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [sha, date, author, subject, body = ''] = s.split('\x1f');
    return { sha, date, author, subject, pr: (subject.match(/\(#(\d+)\)\s*$/) || [])[1] || null, body: body.split('\ndiff --git')[0].trim().slice(0, 700) };
  });
  const noise = /\b(rubocop|lint|cops?|style|format(ting)?|typo|whitespace|frozen_string_literal|prettier|standardrb)\b/i;
  const kept = commits.filter((c) => !noise.test(c.subject));
  return { commits: kept.slice(0, 10), skipped: commits.length - kept.length };
}

const WHY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['why', 'confidence', 'basis', 'history'],
  properties: {
    why: { type: 'string', description: 'Why this line or step exists: the problem it solves or the situation it handles, in two to four plain sentences for someone new to the codebase. Explain the reasoning (e.g. why the location of an account matters), not what the code literally does.' },
    confidence: { type: 'string', enum: ['confident', 'likely', 'unclear'], description: 'confident: the code or history states or directly shows the reason. likely: a reasonable inference the material does not state. unclear: the line seems to have no effect, be unused or redundant, or its purpose cannot be told.' },
    basis: { type: 'string', description: 'One short sentence on what the answer rests on (which lines, which commit or PR), or why it stays uncertain.' },
    history: { type: 'string', description: 'One or two sentences: when this arrived and what it fixed or changed, from the commits given. "" if the commits say nothing useful.' },
  },
};
const WHY_SYSTEM = `You explain why a line of code exists, for an engineer reading this codebase for the first time.
Ground every claim in the source, the callee code and the commit history given. If the history explains the reason, say so and be confident. If you are inferring, say "likely". If the line seems to do nothing, is redundant or unused, say that plainly and mark it unclear. Never invent history.`;

export async function why(idx, repo, repoRoot, id, rid, { generate = true, rev } = {}) {
  const pane = buildPane(idx, id);
  if (!pane) return { error: 'unknown method' };
  const row = findRow(pane.rows, rid);
  if (!row?.lines) return { error: 'unknown row' };
  const m = idx.methods.get(id);
  // a condition is explained with its branches
  const lines = row.children ? row.children.reduce((a, c) => span(a, c.lines), row.lines) : row.lines;
  const hist = lineHistory(repoRoot, m.file, lines[0], lines[1], rev);
  const flatRows = flat([row]);
  const targets = uniq([row.target, ...(row.items || []).map((x) => x.target)].filter(Boolean)).slice(0, 4);
  const extra = targets.map((h) => { const d = idx.methods.get(h); return d?.loc ? `<callee id="${h}" file="${d.file}">\n${numbered(path.join(repoRoot, d.file), d.loc[0], d.loc[2])}\n</callee>` : ''; }).join('\n');
  const material = `${cachedPrimerText(idx, repo, repoRoot)}\n<source file="${m.file}">\n${numbered(path.join(repoRoot, m.file), 1, 260)}\n</source>\n${extra}\n<row method="${id}" lines="${lines.join('-')}">${JSON.stringify(flatRows)}</row>\n<history>\n${hist.commits.map((c) => `${c.date} ${c.sha} ${c.subject}\n${c.body}`).join('\n---\n')}\n</history>`;
  const key = crypto.createHash('sha256').update(`${MODEL}|${VERSION}|why|${id}|${material}`).digest('hex').slice(0, 20);
  const f = cacheFile('why', repo, `${id.replace(/[^\w]+/g, '_')}.${key}`);
  const base = { lines, commits: hist.commits.map(({ body, ...c }) => c), skipped: hist.skipped || 0, historyError: hist.error };
  const hit = readCache(f);
  if (hit) return { ...base, ...hit, cached: true };
  if (!generate) return { ...base, missing: true };
  const out = await ask(WHY_SYSTEM, `${material}\n\nWhy do lines ${lines.join('-')} of ${id} exist?`, WHY_SCHEMA, 1500);
  if (out.error) return { ...base, ...out };
  writeCache(f, out);
  return { ...base, ...out };
}
