// Tiny Ruby tokenizer for readable source on the canvas (not a parser: the
// semantic structure comes from Prism on the server).
const KW = new Set('def end if elsif else unless case when while until for in do return class module self nil true false and or not then begin rescue ensure raise yield super next break redo retry lambda proc private protected public include extend attr_reader attr_accessor require new'.split(' '));
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function highlightLine(line) {
  let out = '';
  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i];
    const rest = line.slice(i);
    let m;
    if (c === '#') { out += `<span class="t-com">${esc(rest)}</span>`; break; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && line[j] !== c) { if (line[j] === '\\') j++; j++; }
      out += `<span class="t-str">${esc(line.slice(i, j + 1))}</span>`; i = j + 1; continue;
    }
    if ((m = rest.match(/^:[a-zA-Z_]\w*[?!]?/)) && !(i > 0 && line[i - 1] === ':')) { out += `<span class="t-sym">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(/^[a-z_]\w*:(?!:)/))) { out += `<span class="t-sym">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(/^@{1,2}\w+/))) { out += `<span class="t-ivar">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(/^[A-Z]\w*/))) { out += `<span class="t-const">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(/^\d[\d_.]*/))) { out += `<span class="t-num">${esc(m[0])}</span>`; i += m[0].length; continue; }
    if ((m = rest.match(/^[a-z_]\w*[?!]?/))) {
      const w = m[0];
      const prev = line.slice(0, i).trimEnd();
      if (KW.has(w)) out += `<span class="t-kw">${w}</span>`;
      else if (prev.endsWith('def')) out += `<span class="t-def">${esc(w)}</span>`;
      else if (prev.endsWith('.')) out += `<span class="t-call">${esc(w)}</span>`;
      else out += esc(w);
      i += w.length; continue;
    }
    out += esc(c); i++;
  }
  return out;
}

export { esc };
