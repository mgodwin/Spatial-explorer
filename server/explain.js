// Optional plain-language layer on top of "go to meaning" (server/meaning.js).
// Claude Haiku reads the deterministic facts card, the concept's own source and the
// repo README, and writes a short "what this is and why it exists" with the jargon
// fields explained. It may not add structure: no new links, rules or edges. Each
// answer is stored per commit under .cache/explain/, so a concept costs once.
// Needs credentials: `ant auth login` or ANTHROPIC_API_KEY. Without them, the panel
// simply shows the deterministic card.

import fs from 'node:fs';
import path from 'node:path';
import { cachedPrimerText } from './primer.js';

const MODEL = process.env.EXPLAIN_MODEL || 'claude-opus-5-5'; // EXPLAIN_MODEL=claude-haiku-5-5 for the cheap tier
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Built on each miss (not cached on failure), so signing in later works without a restart.
let client = null, lastErr = '';
async function getClient() {
  if (client) return client;
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic();
  } catch (e) { lastErr = String(e?.message || e); }
  return client;
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'terms', 'example'],
  properties: {
    summary: { type: 'string', description: 'Two or three plain sentences: what this thing is in the product, and why it exists. For a reader new to this codebase and domain. When a category could be misread (notifications, permissions, settings), name two or three concrete examples in parentheses.' },
    terms: {
      type: 'array',
      description: 'Up to 5 field or rule names that are jargon, each with a short plain meaning.',
      items: { type: 'object', additionalProperties: false, required: ['term', 'means'], properties: { term: { type: 'string' }, means: { type: 'string' } } },
    },
    example: { type: 'string', description: 'One concrete, made-up example instance in one sentence, or empty if none fits.' },
  },
};

const SYSTEM = `You explain parts of a software codebase to an engineer who knows the programming language but not this product or its domain.
Use only what the facts, source and README support. Do not invent relationships, rules or behavior that are not there. If the purpose is unclear from the material, say what it evidently does and stop.
Plain words, no marketing, no restating field lists. Keep the summary under 60 words.`;

function readHead(file, lines) {
  try { return fs.readFileSync(file, 'utf8').split('\n').slice(0, lines).join('\n'); } catch { return ''; }
}

export async function explain(idx, repo, repoRoot, facts, { generate = true } = {}) {
  if (!facts?.id) return { error: 'unknown concept' };
  const dir = path.join(ROOT, '.cache', 'explain', repo, String(idx.sha || 'worktree'), 'e2'); // bump to rewrite summaries after a prompt change
  const file = path.join(dir, facts.id.replace(/[^\w]+/g, '_') + '.json');
  if (fs.existsSync(file)) return { ...JSON.parse(fs.readFileSync(file, 'utf8')), cached: true };
  if (!generate) return { missing: true };

  const c = await getClient();
  if (!c) return { error: /Cannot find (package|module)/.test(lastErr) ? 'no-sdk' : 'no-credentials', detail: lastErr.slice(0, 300) };
  const source = readHead(path.join(repoRoot, facts.file), 220);
  const readme = readHead(path.join(repoRoot, 'README.md'), 60);
  const { about, fields, links, rules, constants, lifecycle, scopes } = facts;
  const material = `${cachedPrimerText(idx, repo, repoRoot)}
<readme>\n${readme}\n</readme>\n<facts>\n${JSON.stringify({ id: facts.id, kind: facts.kind, table: facts.table, about, fields, links, rules, constants, lifecycle, scopes })}\n</facts>\n<source file="${facts.file}">\n${source}\n</source>`;

  let res;
  try {
    res = await c.messages.create({
      model: MODEL,
      max_tokens: 2000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content: `${material}\n\nExplain ${facts.id}.` }],
    });
  } catch (e) {
    const status = e?.status;
    if (status === 401) client = null; // let a fresh sign-in take effect
    const authy = status === 401 || /authentication method|credential|profile/i.test(String(e?.message));
    return { error: authy ? 'no-credentials' : `api error ${status || ''}`.trim(), detail: String(e?.message || e).slice(0, 300) };
  }
  if (res.stop_reason === 'refusal') return { error: 'refused' };
  if (process.env.EXPLAIN_DEBUG) console.log('explain', facts.id, res.usage);
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let out;
  try { out = JSON.parse(text); } catch { return { error: 'unparseable answer' }; }
  const result = { ...out, model: res.model, usage: { in: res.usage.input_tokens, out: res.usage.output_tokens } };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(result));
  return result;
}
