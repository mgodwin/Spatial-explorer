// Tiny per-language tokenizer for readable source on the canvas (not a parser:
// the semantic structure comes from the language frontends on the server).
const words = (s) => new Set(s.split(' '));
const LANGS = {
  ruby: {
    kw: words('def end if elsif else unless case when while until for in do return class module self nil true false and or not then begin rescue ensure raise yield super next break redo retry lambda proc private protected public include extend attr_reader attr_accessor require new'),
    line: '#', def: /def$/, sym: true, ivar: true,
  },
  python: {
    kw: words('def class if elif else for while in not and or is return yield with as try except finally raise import from pass break continue lambda None True False self cls async await global nonlocal assert del match case'),
    line: '#', def: /(def|class)$/, deco: true,
  },
  typescript: {
    kw: words('function class interface type enum if else for while do in of return const let var new this super extends implements import export from default async await try catch finally throw switch case break continue null undefined true false typeof instanceof void static public private protected readonly as get set yield'),
    line: '//', block: true, def: /(function|class|interface|type|enum)$/, tick: true, deco: true,
  },
  go: {
    kw: words('func package import type struct interface map chan go defer select switch case default if else for range return break continue fallthrough goto var const nil true false iota make new len cap append panic recover error string int int64 bool byte'),
    line: '//', block: true, def: /(func|type)$/, tick: true,
  },
};
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function langOf(file = '') {
  if (/\.py$/.test(file)) return 'python';
  if (/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(file)) return 'typescript';
  if (/\.go$/.test(file)) return 'go';
  return 'ruby';
}

export function highlightLine(line, lang = 'ruby') {
  const L = LANGS[lang] || LANGS.ruby;
  let out = '';
  let i = 0;
  const n = line.length;
  if (L.block && /^\s*(\/\*|\*)/.test(line)) return `<span class="t-com">${esc(line)}</span>`;
  while (i < n) {
    const c = line[i];
    const rest = line.slice(i);
    let m;
    if (rest.startsWith(L.line)) { out += `<span class="t-com">${esc(rest)}</span>`; break; }
    if (c === '"' || c === "'" || (L.tick && c === '`')) {
      let j = i + 1;
      while (j < n && line[j] !== c) { if (line[j] === '\\') j++; j++; }
      out += `<span class="t-str">${esc(line.slice(i, j + 1))}</span>`; i = j + 1; continue;
    }
    if (L.sym && (m = rest.match(/^:[a-zA-Z_]\w*[?!]?/)) && !(i > 0 && line[i - 1] === ':')) { out += `<span class="t-sym">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if (L.sym && (m = rest.match(/^[a-z_]\w*:(?!:)/))) { out += `<span class="t-sym">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if (L.ivar && (m = rest.match(/^@{1,2}\w+/))) { out += `<span class="t-ivar">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if (L.deco && (m = rest.match(/^@[\w.]+/))) { out += `<span class="t-sym">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(/^[A-Z]\w*/))) { out += `<span class="t-const">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(/^\d[\d_.]*/))) { out += `<span class="t-num">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(L.sym ? /^[a-z_]\w*[?!]?/ : /^[a-z_$][\w$]*/))) {
      const w = m[0];
      const prev = line.slice(0, i).trimEnd();
      if (L.kw.has(w)) out += `<span class="t-kw">${w}</span>`;
      else if (L.def.test(prev)) out += `<span class="t-def">${esc(w)}</span>`;
      else if (prev.endsWith('.')) out += `<span class="t-call">${esc(w)}</span>`;
      else out += esc(w);
      i += w.length; continue;
    }
    out += esc(c); i++;
  }
  return out;
}

export { esc };
