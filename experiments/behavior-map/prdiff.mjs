// Behavior diff of one commit: two behavior maps (parent and commit) compared happening by happening.
// A happening is matched by its ways in (routes, commands); a change counts when a step, link or risk
// differs and the PR touched the file behind it (or the change comes from the schema, like a cascade).
// Usage: node experiments/behavior-map/prdiff.mjs base.map.json head.map.json <repoDir> <sha> out.json
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const [, , baseF, headF, dir, sha, outF] = process.argv;
const A = JSON.parse(fs.readFileSync(baseF, 'utf8')), B = JSON.parse(fs.readFileSync(headF, 'utf8'));
const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
const files = git('diff', '--name-only', `${sha}^`, sha).trim().split('\n');
const touched = (at) => !!at && files.includes(at.split(':')[0]);
const byStart = (m) => { const r = new Map(); for (const h of m.happenings) for (const s of h.starts) r.set(s.text, h); return r; };
const SA = byStart(A), SB = byStart(B);
const stepKey = (s) => `${s.lane}|${s.label}`;
const changes = [], done = new Set();
for (const [t, h] of SB) {
  const o = SA.get(t);
  const k = `${o?.id}>${h.id}`; if (done.has(k)) continue; done.add(k);
  if (!o) { changes.push({ kind: 'new', id: h.id, name: h.name, starts: h.starts.map((s) => s.text), steps: h.steps, leads: h.leads.map((l) => l.id) }); continue; }
  const os = new Map(o.steps.map((s) => [stepKey(s), s])), hs = new Map(h.steps.map((s) => [stepKey(s), s]));
  const coreTouched = touched(h.core.at) || touched(o.core.at) || h.starts.some((s) => touched(s.at));
  const added = [...hs].filter(([x, s]) => !os.has(x) && (coreTouched || touched(s.at))).map(([, s]) => s);
  const removed = [...os].filter(([x, s]) => !hs.has(x) && (coreTouched || touched(s.at))).map(([, s]) => s);
  // the same effect moved between "right away" and "later"
  const moved = [];
  for (const a of added.slice()) { const r = removed.find((x) => x.label === a.label); if (r) { moved.push({ label: a.label, from: r.lane, to: a.lane }); added.splice(added.indexOf(a), 1); removed.splice(removed.indexOf(r), 1); } }
  const risk = h.risk.map((r) => r.t).filter((x) => !o.risk.some((r) => r.t === x)).map((x) => ({ now: x, was: o.risk.find((r) => r.t.split(',')[0] === x.split(',')[0])?.t || null }));
  const lo = new Set(o.leads.map((l) => l.id)), lh = new Set(h.leads.map((l) => l.id));
  const leadsAdded = coreTouched ? [...lh].filter((x) => !lo.has(x)) : [], leadsRemoved = coreTouched ? [...lo].filter((x) => !lh.has(x)) : [];
  if (added.length || removed.length || moved.length || risk.length || leadsAdded.length || leadsRemoved.length || (coreTouched && o.id !== h.id))
    changes.push({ kind: 'changed', id: h.id, was: o.id, name: h.name, starts: [t], added, removed, moved, risk, leadsAdded, leadsRemoved, coreTouched });
}
const editedAt = {};
let out_coverage = null;
// Behaviors that run code the PR edited, though the map's steps look the same (a new guard, a changed query):
// walk each behavior's calls (jobs and callbacks too) and see whether it reaches a method whose lines the PR changed.
{
  const { getIndex, REPOS } = await import('../../server/server.js');
  const { flowIndex } = await import('../../server/flow.js');
  const idx = await getIndex(B.repo, sha), F = flowIndex(idx, REPOS[B.repo]);
  const hunks = new Map();
  let cur = null;
  for (const ln of git('diff', '-U0', `${sha}^`, sha).split('\n')) {
    const f = /^\+\+\+ b\/(.*)/.exec(ln); if (f) { cur = f[1]; hunks.set(cur, []); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(ln); if (h && cur) hunks.get(cur).push([+h[1], +h[1] + Math.max(0, (h[2] === undefined ? 1 : +h[2]) - 1)]);
  }
  const edited = new Set();
  for (const m of idx.methods.values()) { const hs = hunks.get(m.file); if (hs && m.loc && hs.some(([a, b]) => a <= m.loc[2] && b >= m.loc[0])) edited.add(m.id); }
  for (const id of edited) { const m = idx.methods.get(id); editedAt[id] = `${m.file}:${m.loc[0]}`; }
  const reaches = (from) => {
    const seen = new Set([from]), hit = []; let q = [from];
    while (q.length && seen.size < 3000) { const nx = []; for (const id of q) { if (edited.has(id)) hit.push(id); for (const e of F.out.get(id) || []) if (e.to && !seen.has(e.to) && e.conf !== 'override') { seen.add(e.to); nx.push(e.to); } } q = nx; }
    return hit;
  };
  // Coverage: every changed line outside tests lands in exactly one bucket, so "is the map missing something?"
  // has an answer per PR. Anything in `decl` (class-level lines) or `nocaller` is not on the map.
  const isTest = (f) => /(^|\/)(test|spec)\//.test(f);
  const startAt = new Set(B.happenings.flatMap((h) => h.starts.map((s) => s.at)).filter(Boolean));
  const viaBehavior = new Set();
  for (const h of B.happenings) { const seen = new Set([h.id, ...(h.alias || [])]); let q = [...seen];
    while (q.length && seen.size < 3000) { const nx = []; for (const id of q) for (const e of F.out.get(id) || []) if (e.to && !seen.has(e.to) && e.conf !== 'override') { seen.add(e.to); nx.push(e.to); } q = nx; }
    for (const id of seen) if (edited.has(id)) viaBehavior.add(id); }
  const callers = new Map();
  for (const [from, es] of F.out) for (const e of es) if (e.to) callers.set(e.to, (callers.get(e.to) || 0) + 1);
  const coverage = { behavior: [], entry: [], guard: [], nocaller: [], decl: [], read: [], screens: [], other: [] };
  for (const id of edited) {
    const m = idx.methods.get(id), at = `${m.file}:${m.loc[0]}`;
    if (isTest(m.file)) continue;
    const isStart = [...startAt].some((x) => x.split(':')[0] === m.file && +x.split(':')[1] >= m.loc[0] && +x.split(':')[1] <= m.loc[2]);
    const b = viaBehavior.has(id) ? 'behavior' : isStart ? 'entry' : callers.get(id) || /Controller#/.test(id) || /Job#perform$/.test(id) ? 'guard' : 'nocaller';
    coverage[b].push({ id, at });
  }
  const inMethod = (f, l) => [...idx.methods.values()].some((m) => m.file === f && m.loc && l >= m.loc[0] && l <= m.loc[2]);
  for (const [f, hs] of hunks) {
    if (isTest(f)) continue;
    if (/\.(erb|haml|slim|jsx|tsx|vue|svelte|html)$/.test(f)) { coverage.screens.push(f); continue; }
    if (/^config\/(routes|recurring)|^db\/|schema/.test(f)) { coverage.read.push(f); continue; }
    if (!/\.rb$/.test(f)) { coverage.other.push(f); continue; }
    const src = git('show', `${sha}:${f}`).split('\n');
    for (const [a, b] of hs) for (let l = a; l <= b; l++) { const t = (src[l - 1] || '').trim(); if (t && t !== 'end' && !inMethod(f, l)) coverage.decl.push({ at: `${f}:${l}`, text: t }); }
  }
  // wiring that the map already reflects: class headers, visibility, comments
  coverage.decl = coverage.decl.filter((d) => !/^(class|module)\s|^(private|protected|public)$|^#|^include\s|^extend\s/.test(d.text));
  // before_action/after_action :name makes that method a guard on every action of the controller
  const hooked = new Set(coverage.decl.flatMap((d) => /^(before|after|around)_action\s/.test(d.text) ? [...d.text.matchAll(/:(\w+[?!]?)/g)].map((x) => x[1]) : []));
  for (const x of coverage.nocaller.slice()) if (hooked.has(x.id.split('#')[1])) { coverage.nocaller.splice(coverage.nocaller.indexOf(x), 1); coverage.guard.push(x); }
  coverage.decl = coverage.decl.filter((d) => !/^(before|after|around)_action\s/.test(d.text));
  out_coverage = coverage;
  for (const h of B.happenings) {
    const hit = [...new Set([h.id, ...(h.alias || [])].flatMap(reaches))];
    if (!hit.length) continue;
    const c = changes.find((x) => x.id === h.id);
    if (c) { c.runs = hit; continue; }
    changes.push({ kind: 'reaches', id: h.id, name: h.name, starts: h.starts.map((s) => s.text), runs: hit });
  }
}
for (const [t, h] of SA) if (!SB.has(t)) changes.push({ kind: 'gone', id: h.id, name: h.name, starts: [t] });
const things = B.things.filter((x) => !A.things.some((y) => y.id === x.id)).map((x) => x.id);
// records whose model file the PR touched (new columns, scopes, validations)
const changedThings = B.things.filter((x) => touched(x.at) && !things.includes(x.id)).map((x) => x.id);
// columns each record gained or lost
const colsChanged = {};
for (const x of B.things) { const o = A.things.find((y) => y.id === x.id); if (!o) continue; const add = x.cols.filter((c) => !o.cols.includes(c)), rm = o.cols.filter((c) => !x.cols.includes(c)); if (add.length || rm.length) colsChanged[x.id] = { add, rm }; }
for (const id of Object.keys(colsChanged)) if (!changedThings.includes(id) && !things.includes(id)) changedThings.push(id);
const migrations = files.filter((f) => /^db\/(post_)?migrate\//.test(f)).map((f) => ({ file: f, text: git('show', `${sha}:${f}`) }));
const out = { sha, subject: git('log', '-1', '--format=%s', sha).trim(), author: git('log', '-1', '--format=%an', sha).trim(), date: git('log', '-1', '--format=%as', sha).trim(), files: files.length, changes, newThings: things, changedThings, colsChanged, migrations, editedAt, coverage: out_coverage };
fs.writeFileSync(outF, JSON.stringify(out));
for (const c of changes) console.log(c.kind, c.name, c.runs ? 'runs ' + c.runs.join(',') : '', c.kind === 'changed' ? JSON.stringify({ add: c.added.map(stepKey), rm: c.removed.map(stepKey), mv: c.moved, risk: c.risk, la: c.leadsAdded, lr: c.leadsRemoved }) : '');
console.log('coverage', Object.fromEntries(Object.entries(out_coverage).map(([k, v]) => [k, v.length])));
console.log('new things', things, 'migrations', migrations.map((m) => m.file));
