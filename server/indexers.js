// Language frontends. Every frontend compiles a repository (optionally at a git
// revision) into the same behavioral IR (see indexer/index.rb for the reference
// schema), so the server and the canvas never branch on language.
//
//   ruby       indexer/index.rb            Prism
//   python     indexer/python/index.py     stdlib ast
//   typescript indexer/ts/index.mjs        TypeScript compiler API + type checker
//   go         indexer/go (built once)     go/parser + go/types
//
// The language is detected from the tracked files unless repos.json says
// { "name": { "path": "...", "lang": "python" } }.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');

const EXT = { ruby: /\.(rb|rake)$/, python: /\.py$/, typescript: /\.(ts|tsx|mts|cts)$/, go: /\.go$/ };
const SKIP = /(^|\/)(vendor|node_modules|dist|build|spec|test|tests|__tests__|migrations?|fixtures)\//;

export function detectLanguage(root) {
  let files = [];
  try { files = execFileSync('git', ['-C', root, 'ls-files'], { maxBuffer: 1 << 28 }).toString().split('\n'); } catch { /* not a git repo */ }
  const n = {};
  for (const f of files) {
    if (SKIP.test(f)) continue;
    for (const [lang, re] of Object.entries(EXT)) if (re.test(f)) n[lang] = (n[lang] || 0) + 1;
  }
  if (fs.existsSync(path.join(root, 'Gemfile')) && (n.ruby || 0) > 0 && (n.ruby || 0) >= 0.3 * Math.max(...Object.values(n))) return 'ruby';
  const best = Object.entries(n).sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : 'ruby';
}

function goBinary() {
  const src = path.join(ROOT, 'indexer', 'go');
  const bin = path.join(CACHE, 'spatial-go-indexer');
  const newest = Math.max(...fs.readdirSync(src).map((f) => fs.statSync(path.join(src, f)).mtimeMs));
  if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < newest) {
    execFileSync('go', ['build', '-o', bin, '.'], { cwd: src, stdio: 'inherit' });
  }
  return bin;
}

// -> { lang, stamp (file whose mtime invalidates cached indexes), run(root, rev) }
export function indexerFor(root, lang = detectLanguage(root)) {
  const big = { maxBuffer: 1 << 30 };
  switch (lang) {
    case 'python': {
      const f = path.join(ROOT, 'indexer', 'python', 'index.py');
      return { lang, stamp: f, run: (r, rev) => run('python3', ['-I', f, r, ...(rev ? [rev] : [])], big) };
    }
    case 'typescript': case 'javascript': {
      const f = path.join(ROOT, 'indexer', 'ts', 'index.mjs');
      return { lang: 'typescript', stamp: f, run: (r, rev) => run(process.execPath, ['--max-old-space-size=8192', f, r, ...(rev ? [rev] : [])], big) };
    }
    case 'go': {
      const f = path.join(ROOT, 'indexer', 'go', 'main.go');
      return { lang, stamp: f, run: (r, rev) => run(goBinary(), [r, ...(rev ? [rev] : [])], big) };
    }
    default: {
      const f = path.join(ROOT, 'indexer', 'index.rb');
      return { lang: 'ruby', stamp: f, run: (r, rev) => run('ruby', [f, r, ...(rev ? [rev] : [])], big) };
    }
  }
}
