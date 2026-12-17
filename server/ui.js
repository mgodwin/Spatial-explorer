// Start from the UI: a phrase the person sees on screen -> the translation keys that
// carry it -> the front-end files that show it -> the actions those files import -> the
// API requests those actions make -> the controller action (an entry point in the flow
// index). Deterministic text matching, one import hop; it says which step each answer
// came from so a guess never looks like a fact.
import fs from 'node:fs';
import path from 'node:path';

const cache = new Map(); // repoRoot -> { locales, files }

function walk(dir, out) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === '__tests__') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(jsx?|tsx?)$/.test(e.name) && !/\.(test|spec|stories)\./.test(e.name)) out.push(p);
  }
  return out;
}

function load(repoRoot) {
  if (cache.has(repoRoot)) return cache.get(repoRoot);
  const jsRoot = path.join(repoRoot, 'app/javascript');
  const files = new Map();
  for (const f of walk(jsRoot, [])) files.set(f, fs.readFileSync(f, 'utf8'));
  const locales = {};
  for (const f of files.keys()) void f;
  // every en.json under app/javascript (Mastodon keeps one per app)
  const findEn = (d) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory() && e.name !== 'node_modules') findEn(p); else if (e.name === 'en.json' && /locales/.test(d)) Object.assign(locales, JSON.parse(fs.readFileSync(p, 'utf8'))); } } catch { /* none */ } };
  findEn(jsRoot);
  const c = { jsRoot, files, locales };
  cache.set(repoRoot, c);
  return c;
}

function resolveImport(c, from, spec) {
  let base;
  if (spec.startsWith('@/')) base = path.join(c.jsRoot, spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const ext of ['', '.js', '.ts', '.tsx', '.jsx', '/index.js', '/index.ts', '/index.tsx']) if (c.files.has(base + ext)) return base + ext;
  return null;
}

// the body of `export function name` / `export const name =` in a module
function bodyOf(src, name) {
  const re = new RegExp(`export\\s+(?:async\\s+)?(?:function\\s+${name}\\b|const\\s+${name}\\s*=)`);
  const m = re.exec(src);
  if (!m) return null;
  const rest = src.slice(m.index + 1);
  const end = rest.search(/\nexport\s/);
  return { text: end < 0 ? rest : rest.slice(0, end), line: src.slice(0, m.index).split('\n').length };
}

// API requests written in a piece of front-end code
function requests(text) {
  const out = [];
  for (const m of text.matchAll(/\.(get|post|put|patch|delete)\(\s*[`'"](\/api\/[^`'"]+)[`'"]/g)) out.push({ verb: m[1].toUpperCase(), url: m[2] });
  for (const m of text.matchAll(/apiRequest(Get|Post|Put|Patch|Delete)\s*(?:<[^>]*>)?\(\s*[`'"]([^`'"]+)[`'"]/g)) out.push({ verb: m[1].toUpperCase(), url: '/api/' + m[2].replace(/^\//, '') });
  return out.map((r) => ({ ...r, url: r.url.replace(/\$\{[^}]+\}/g, ':id').replace(/\?.*$/, '') }));
}

const norm = (s) => s.replace(/:\w+/g, ':x').replace(/\/$/, '');
const words = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const camelWords = (s) => s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function uiSearch(repoRoot, q, entryList) {
  const c = load(repoRoot);
  const qw = words(q);
  if (!qw.length) return [];
  const hits = Object.entries(c.locales).filter(([, v]) => typeof v === 'string' && qw.every((w) => v.toLowerCase().includes(w)));
  // shortest strings first: "Authorize" beats a sentence that happens to contain the word
  hits.sort((a, b) => a[1].length - b[1].length);
  const byUrl = new Map(entryList.filter((e) => e.kind === 'http').map((e) => [norm(e.text), e]));
  const out = [];
  const GENERIC = new Set(['short', 'confirm', 'label', 'title', 'button', 'action', 'long', 'hint', 'placeholder', 'name', 'and', 'others']);
  const exportsIdx = c.exportsIdx || (c.exportsIdx = (() => {
    const xs = [];
    for (const [file, src] of c.files) {
      if (!/\/(actions|api)\//.test(file)) continue;
      for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function\s+(\w+)|const\s+(\w+)\s*=)/g)) xs.push({ file, name: m[1] || m[2] });
    }
    return xs;
  })());
  for (const [key, label] of hits.slice(0, 8)) {
    const segs = key.split('.');
    const actW = new Set(words(segs[segs.length - 1]).filter((w) => !GENERIC.has(w)));
    const objW = new Set(segs.slice(0, -1).flatMap(words).map((w) => w.replace(/s$/, '')));
    const scoreOf = (name) => {
      const cw = camelWords(name).map((w) => w.replace(/s$/, ''));
      if (!cw.some((w) => actW.has(w) || actW.has(w + 's'))) return 0;
      // the action words must lead the name (authorizeFollowRequest, not fetchAuthorized...)
      if (!actW.has(cw[0]) && !actW.has(cw[0] + 's')) return 0;
      if (/(Request|Success|Fail)$/.test(name) && !/FollowRequest$/.test(name)) return 0;
      const extra = cw.filter((w) => !objW.has(w) && !actW.has(w) && !actW.has(w + 's')).length;
      return 2 + cw.filter((w) => objW.has(w)).length - extra * 0.5;
    };
    const seen = new Set();
    const shown = [];
    const push = (file, mod, name, b, by) => {
      let reqs = requests(b.text);
      if (!reqs.length) {
        // one more hop: thin wrappers (reblog -> apiReblog) call an imported request helper
        const msrc = c.files.get(mod);
        for (const im of msrc.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
          const m2 = resolveImport(c, mod, im[2]);
          if (!m2) continue;
          for (const raw of im[1].split(',')) {
            const n2 = raw.trim().split(/\s+as\s+/)[0].replace(/^type\s+/, '');
            if (!n2 || !new RegExp(`\\b${n2}\\(`).test(b.text)) continue;
            const b2 = bodyOf(c.files.get(m2), n2);
            if (b2) reqs = reqs.concat(requests(b2.text));
          }
        }
      }
      for (const r of reqs) {
        const e = byUrl.get(norm(`${r.verb} ${r.url}`));
        out.push({ label, key, shownIn: file ? path.relative(repoRoot, file) : null, action: name, actionFile: path.relative(repoRoot, mod), actionLine: b.line, request: `${r.verb} ${r.url}`, id: e?.id || null, by, score: scoreOf(name) + (by === 'import' ? 10 : 0) });
      }
    };
    for (const [file, src] of c.files) {
      if (!src.includes(`'${key}'`) && !src.includes(`"${key}"`)) continue;
      shown.push(file);
      for (const im of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
        const mod = resolveImport(c, file, im[2]);
        if (!mod) continue;
        for (const raw of im[1].split(',')) {
          const name = raw.trim().split(/\s+as\s+/)[0].replace(/^type\s+/, '');
          if (!name || seen.has(mod + name) || !scoreOf(name)) continue;
          seen.add(mod + name);
          const b = bodyOf(c.files.get(mod), name);
          if (b) push(file, mod, name, b, 'import');
        }
      }
    }
    if (shown.length && !out.some((o) => o.key === key && o.request)) {
      // the screen dispatches through something we can't follow: match action modules by name
      const cands0 = exportsIdx.map((x) => ({ ...x, s: scoreOf(x.name) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
      const cands = cands0.filter((x) => x.s === cands0[0].s).slice(0, 3);
      for (const x of cands) { const b = bodyOf(c.files.get(x.file), x.name); if (b) push(shown[0], x.file, x.name, b, 'name'); }
    }
    if (!out.some((o) => o.key === key) && shown.length) out.push({ label, key, shownIn: path.relative(repoRoot, shown[0]), action: null, request: null, id: null, by: null, score: 0 });
  }
  // one row per (label, request), best evidence first
  const best = new Map();
  for (const o of out.sort((a, b) => b.score - a.score)) { const k = `${o.label}|${o.request}`; if (!best.has(k)) best.set(k, o); }
  return [...best.values()].slice(0, 12);
}
