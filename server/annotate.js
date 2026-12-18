// Per-node semantic annotations (Claude Haiku), on top of the deterministic graph.
//
// Static analysis owns topology, types, execution relationships and source locations.
// This layer only supplies human-readable meaning for one method: a domain-purpose
// headline, a one-sentence explanation, input roles, outputs/state changes, conditions,
// async/external effects, concepts, and source evidence (line numbers) for its claims.
//
// Material = the method's file, the deterministic purpose card, caller ids, the source
// of the methods/jobs it hands off to, facts about its input concepts, a test that
// names the class, and the README head. The cache key is a hash of that material, so
// an annotation is invalidated exactly when the method or any of its dependencies
// change (source revision + dependency fingerprint). Lookups with mode=cached never
// call the model; the client uses that during zoom/pan and only asks to generate on an
// explicit action (opening or focusing a card).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { meaning } from './meaning.js';
import { cachedPrimerText } from './primer.js';

const MODEL = process.env.EXPLAIN_MODEL || 'claude-opus-5-5'; // EXPLAIN_MODEL=claude-haiku-5-5 for the cheap tier
const VERSION = 'a6';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

let client = null, lastErr = '';
async function getClient() {
  if (client) return client;
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic();
  } catch (e) { lastErr = String(e?.message || e); }
  return client;
}

const str = (description) => ({ type: 'string', description });
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'summary', 'detail', 'inputs', 'outputs', 'conditions', 'async', 'concepts', 'evidence', 'unsure'],
  properties: {
    headline: str('What this accomplishes for users of the product, 3 to 7 words, sentence case, in product language, never a paraphrase of the method name. E.g. "Move a user\'s followers to their new account".'),
    summary: str('One sentence, at most 20 words, in the product\'s own words (use domain terms like "account" as plain words; do not define them). What happens, not how. When a category could be misread (notifications, permissions, settings), name two or three concrete examples in parentheses.'),
    detail: str('Two to five short sentences for someone new to the product: what happens step by step in product terms, why it matters, and notable conditions or side effects. No code identifiers.'),
    inputs: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'role'], properties: { name: str('Parameter name as in code'), role: str('Its role in the domain, under 12 words') } } },
    outputs: { type: 'array', description: 'State changes, records written, return values, in plain words.', items: { type: 'object', additionalProperties: false, required: ['text', 'kind', 'line'], properties: { text: str('Under 14 words'), kind: { type: 'string', enum: ['state', 'record', 'return', 'job', 'external'] }, line: { type: 'integer', description: 'Source line number that shows it, 0 if none' } } } },
    conditions: { type: 'array', description: 'Important decisions, as "if X, then Y" in plain words.', items: { type: 'object', additionalProperties: false, required: ['text', 'line'], properties: { text: str('Under 18 words'), line: { type: 'integer' } } } },
    async: { type: 'array', description: 'Work started for later or sent to other servers/systems.', items: { type: 'object', additionalProperties: false, required: ['text', 'line'], properties: { text: str('Under 16 words'), line: { type: 'integer' } } } },
    concepts: { type: 'array', description: 'Up to 4 domain concepts this touches, each with a short meaning.', items: { type: 'object', additionalProperties: false, required: ['name', 'means'], properties: { name: str('Concept name, usually a class'), means: str('Under 16 words') } } },
    evidence: { type: 'array', description: 'For the headline and explanation: source lines that support them.', items: { type: 'object', additionalProperties: false, required: ['claim', 'file', 'line'], properties: { claim: str('Short'), file: str('Relative path'), line: { type: 'integer' } } } },
    unsure: str('What could not be determined from the material, or empty.'),
  },
};

const SYSTEM = `You annotate one method of a codebase for an engineer who knows the language but not this product or its domain.
The call graph, types and effects have already been computed by static analysis and are given to you as facts; do not add, remove or contradict structure. Your job is meaning: say what the code accomplishes in the product's own terms, not by restating identifiers.
Write like a senior engineer briefing a new teammate in one breath: concrete, product-level, short. Prefer what a user of the product would notice ("hides this person's posts from your timelines") over mechanics ("creates a record"). Never restate the method or class name in other words.
When a <primer> is given, use its everyday terms so the reader can look them up.
Use only what the material supports. Cite line numbers from the numbered source. When something cannot be resolved (dynamic dispatch, unknown types, unclear intent), say so in "unsure" rather than guessing.`;

function numbered(file, from = 1, to = 1e9) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').slice(from - 1, to).map((l, i) => `${String(from + i).padStart(4)}  ${l}`).join('\n');
  } catch { return ''; }
}
function readHead(file, n) { try { return fs.readFileSync(file, 'utf8').split('\n').slice(0, n).join('\n'); } catch { return ''; } }

function findTest(repoRoot, owner) {
  const base = owner.split('::').pop().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  for (const dir of ['spec', 'test']) {
    if (!fs.existsSync(path.join(repoRoot, dir))) continue;
    try {
      const out = execFileSync('find', [path.join(repoRoot, dir), '-name', `${base}_spec.rb`, '-o', '-name', `${base}_test.rb`], { encoding: 'utf8', timeout: 3000 }).trim().split('\n').filter(Boolean);
      if (out[0]) return path.relative(repoRoot, out[0]);
    } catch { /* none */ }
  }
  return null;
}

// Everything the model sees, and the fingerprint of it.
export function material(idx, repoRoot, id, repo = '') {
  const m = idx.methodFull(id);
  if (!m?.id) return null;
  const parts = [];
  const pr = repo ? cachedPrimerText(idx, repo, repoRoot) : '';
  if (pr) parts.push(pr);
  parts.push(`<readme>\n${readHead(path.join(repoRoot, 'README.md'), 40)}\n</readme>`);
  parts.push(`<method id="${m.id}" file="${m.file}" lines="${(m.loc || []).join('-')}">\n<file_source>\n${numbered(path.join(repoRoot, m.file), 1, 220)}\n</file_source>\n</method>`);
  parts.push(`<static_facts>\n${JSON.stringify({ purpose: m.purpose, params: m.params, callers: (m.callers || []).slice(0, 8) })}\n</static_facts>`);
  const deps = new Set();
  for (const s of m.purpose?.steps || []) for (const e of s.effects || []) if (e.target) deps.add(e.target);
  for (const o of m.ops || []) if (o.k === 'SPAWN' && o.target) deps.add(o.target);
  for (const dep of [...deps].slice(0, 4)) {
    const d = idx.methodFull(dep);
    if (!d?.file || !d.loc) continue;
    parts.push(`<handoff id="${dep}" file="${d.file}">\n${numbered(path.join(repoRoot, d.file), Math.max(1, d.loc[0] - 2), d.loc[1] + 25)}\n</handoff>`);
  }
  const types = new Set([...(m.purpose?.inputs || []), ...(m.purpose?.aliases || [])].map((x) => x.type).filter(Boolean));
  for (const t of [...types].slice(0, 3)) {
    const f = meaning(idx, repoRoot, t);
    if (f?.id) parts.push(`<concept id="${t}">\n${JSON.stringify({ about: f.about, fields: (f.fields || []).map((x) => x.name), links: f.links, rules: (f.rules || []).map((r) => r.text) })}\n</concept>`);
  }
  const test = findTest(repoRoot, m.owner);
  if (test) parts.push(`<test file="${test}">\n${readHead(path.join(repoRoot, test), 90)}\n</test>`);
  const text = parts.join('\n');
  const key = crypto.createHash('sha256').update(`${MODEL}|${VERSION}|${id}|${text}`).digest('hex').slice(0, 20);
  return { m, text, key };
}

export async function annotate(idx, repo, repoRoot, id, { generate = false } = {}) {
  const mat = material(idx, repoRoot, id, repo);
  if (!mat) return { error: 'unknown method' };
  const dir = path.join(ROOT, '.cache', 'annotate', repo);
  const file = path.join(dir, `${id.replace(/[^\w]+/g, '_')}.${mat.key}.json`);
  if (fs.existsSync(file)) return { ...JSON.parse(fs.readFileSync(file, 'utf8')), cached: true, key: mat.key };
  if (!generate) return { missing: true, key: mat.key };

  const c = await getClient();
  if (!c) return { error: /Cannot find (package|module)/.test(lastErr) ? 'no-sdk' : 'no-credentials', detail: lastErr.slice(0, 300) };
  let res;
  try {
    res = await c.messages.create({
      model: MODEL,
      max_tokens: 3000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content: `${mat.text}\n\nAnnotate ${id}.` }],
    });
  } catch (e) {
    const status = e?.status;
    if (status === 401) client = null;
    const authy = status === 401 || /authentication method|credential|profile/i.test(String(e?.message));
    return { error: authy ? 'no-credentials' : `api error ${status || ''}`.trim(), detail: String(e?.message || e).slice(0, 300) };
  }
  if (res.stop_reason === 'refusal') return { error: 'refused' };
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let out;
  try { out = JSON.parse(text); } catch { return { error: 'unparseable answer' }; }
  // keep only evidence that points at real lines of files we showed
  out.evidence = (out.evidence || []).filter((e) => e.line > 0 && mat.text.includes(`file="${e.file}"`));
  const result = { ...out, id, model: res.model, usage: { in: res.usage.input_tokens, out: res.usage.output_tokens } };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(result));
  return { ...result, key: mat.key };
}
