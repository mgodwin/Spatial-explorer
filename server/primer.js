// A plain-language primer for a whole repository, written once per repo by an LLM:
// what the product is, its core concepts in words a non-technical person follows, and
// the main things people do with it. Every node annotation is written with this as
// context, and glossary terms on cards explain themselves on hover.
//
// Material: README, docs/*.md heads, user-facing strings from the locale files (hints,
// descriptions, explanations), the most-used models with their own comments and
// associations, and the route resource names. Cached by a hash of that material.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { locale } from './meaning.js';

const MODEL = process.env.EXPLAIN_MODEL || 'claude-opus-5-5';
const VERSION = 'p1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

let client = null, lastErr = '';
async function getClient() {
  if (client) return client;
  try { const { default: Anthropic } = await import('@anthropic-ai/sdk'); client = new Anthropic(); } catch (e) { lastErr = String(e?.message || e); }
  return client;
}
const str = (description) => ({ type: 'string', description });
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['product', 'primer', 'glossary', 'activities'],
  properties: {
    product: str('One or two sentences: what this product is and who uses it, for someone who has never heard of it.'),
    primer: str('At most 180 words, plain language a non-technical person follows: how the product works, the main ideas, and anything unusual about it (e.g. being made of many independent servers). No code identifiers.'),
    glossary: {
      type: 'array', description: '12 to 25 core concepts, most important first.',
      items: { type: 'object', additionalProperties: false, required: ['term', 'plain', 'model', 'aka'], properties: {
        term: str('The everyday name, lower case, e.g. "account"'),
        plain: str('One sentence, at most 22 words, a non-technical person understands'),
        model: str('The class that represents it in the code, exactly as listed, or empty'),
        aka: { type: 'array', items: { type: 'string' }, description: 'Other words the code or UI uses for it, e.g. "instance" for "server"' },
      } },
    },
    activities: {
      type: 'array', description: 'Up to 8 main things people do with the product.',
      items: { type: 'object', additionalProperties: false, required: ['name', 'plain'], properties: { name: str('2 to 5 words'), plain: str('One sentence') } },
    },
  },
};
const SYSTEM = `You write the orientation page for a codebase, for a reader who knows nothing about the product or its field, possibly not even software. Use the README, docs, the product's own user-facing text and the list of core data types. Explain concepts the way the product's own help text would, in everyday words. Only claim what the material supports.`;

function read(file, n) { try { return fs.readFileSync(file, 'utf8').split('\n').slice(0, n).join('\n'); } catch { return ''; } }

export function primerMaterial(idx, repoRoot) {
  const parts = [`<readme>\n${read(path.join(repoRoot, 'README.md'), 120)}\n</readme>`];
  try {
    for (const f of fs.readdirSync(path.join(repoRoot, 'docs')).filter((f) => f.endsWith('.md')).slice(0, 3)) parts.push(`<doc file="docs/${f}">\n${read(path.join(repoRoot, 'docs', f), 40)}\n</doc>`);
  } catch { /* no docs */ }
  // user-facing explanations from the UI text
  const loc = locale(repoRoot);
  const ui = Object.entries(loc).filter(([k]) => !/^(devise|doorkeeper|activerecord\.errors|errors|user_mailer|admin_mailer|notification_mailer)\./.test(k)).filter(([k, v]) => /(desc|hint|explanation|body|lead|subtitle|description)(_html)?$/.test(k) && v.length > 40 && v.length < 260 && !/%\{.*%\{/.test(v))
    .sort((a, b) => (a[0].startsWith('admin.') ? 1 : 0) - (b[0].startsWith('admin.') ? 1 : 0))
    .map(([k, v]) => `${k}: ${v.replace(/<[^>]+>/g, '')}`).slice(0, 160);
  parts.push(`<ui_text>\n${ui.join('\n')}\n</ui_text>`);
  // the most-referenced models
  const refs = new Map();
  for (const m of idx.methods.values()) for (const o of m.ops || []) if (o.model) refs.set(o.model, (refs.get(o.model) || 0) + 1);
  const top = [...refs].sort((a, b) => b[1] - a[1]).map(([id]) => idx.entities.get(id)).filter((e) => e && (e.ar || e.table)).slice(0, 40);
  parts.push(`<core_types>\n${top.map((e) => `${e.id} (table ${e.table || '?'}) links: ${(e.rails?.associations || []).slice(0, 8).map((a) => a.name).join(', ')}`).join('\n')}\n</core_types>`);
  parts.push(`<routes>\n${read(path.join(repoRoot, 'config/routes.rb'), 120).split('\n').filter((l) => /resources?|namespace|get |post /.test(l)).slice(0, 60).join('\n')}\n</routes>`);
  const text = parts.join('\n');
  return { text, key: crypto.createHash('sha256').update(`${MODEL}|${VERSION}|${text}`).digest('hex').slice(0, 20) };
}

export async function primer(idx, repo, repoRoot, { generate = false } = {}) {
  const mat = primerMaterial(idx, repoRoot);
  const dir = path.join(ROOT, '.cache', 'primer', repo);
  const file = path.join(dir, `${mat.key}.json`);
  if (fs.existsSync(file)) return { ...JSON.parse(fs.readFileSync(file, 'utf8')), cached: true, key: mat.key };
  if (!generate) return { missing: true, key: mat.key };
  const c = await getClient();
  if (!c) return { error: 'no-credentials', detail: lastErr.slice(0, 300) };
  let res;
  try {
    res = await c.messages.create({ model: MODEL, max_tokens: 6000, output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } }, system: SYSTEM, messages: [{ role: 'user', content: `${mat.text}\n\nWrite the orientation page.` }] });
  } catch (e) {
    const status = e?.status;
    if (status === 401) client = null;
    const authy = status === 401 || /authentication method|credential|profile/i.test(String(e?.message));
    return { error: authy ? 'no-credentials' : `api error ${status || ''}`.trim(), detail: String(e?.message || e).slice(0, 300) };
  }
  if (res.stop_reason === 'refusal') return { error: 'refused' };
  let out;
  try { out = JSON.parse(res.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return { error: 'unparseable answer' }; }
  out.glossary = (out.glossary || []).map((g) => ({ ...g, model: g.model && idx.entities.has(g.model) ? g.model : '' }));
  const result = { ...out, model: res.model, usage: { in: res.usage.input_tokens, out: res.usage.output_tokens } };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(result));
  return { ...result, key: mat.key };
}

// For annotations: the cached primer only (never generates), compact.
export function cachedPrimerText(idx, repo, repoRoot) {
  const mat = primerMaterial(idx, repoRoot);
  const file = path.join(ROOT, '.cache', 'primer', repo, `${mat.key}.json`);
  if (!fs.existsSync(file)) return '';
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  return `<primer>\n${p.product}\n${p.primer}\nGlossary:\n${(p.glossary || []).map((g) => `- ${g.term}${g.aka?.length ? ` (${g.aka.join(', ')})` : ''}: ${g.plain}`).join('\n')}\n</primer>`;
}
