// Behavior region: a method drawn as a visual intermediate representation.
//
// Grammar (Mark, Dec 16):
//   public method  -> region whose body is its steps in order
//   condition      -> branch with a yes lane and a no lane
//   private helper -> nested operation, collapsed by default (expand in place)
//   model instance -> data object (new record with its fields)
//   persistence    -> state transition on a record (saved / updated / removed)
//   external call  -> the only thing that becomes an edge to another component
//   callback       -> badge on what triggers it, never auto-expanded
//
// Everything is derived from the story tree the server builds from the IR
// (server/story.js). Nothing here invents behavior; unresolved operations stay
// visible as a "?" chip.

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const shortName = (id) => String(id || '').split('#').pop().split('::').pop();
const shortModel = (m) => String(m || '').split('::').pop();
const words = (s) => String(s || '').replace(/^@+/, '').replace(/[!?]$/, '').replace(/_/g, ' ');

// "local? && public_key.blank? && keypairs.empty?" -> "local, no public key, no keypairs"
export function humanCond(raw) {
  let c = String(raw || '').trim().replace(/^(if|unless|elsif|while|until|when)\s+/, '');
  const neg = /^unless\b/.test(String(raw || '').trim());
  const part = (p) => {
    p = p.trim().replace(/^\((.*)\)$/, '$1');
    let not = false;
    if (p.startsWith('!')) { not = true; p = p.slice(1); }
    let m;
    if ((m = p.match(/^(.+?)\.(blank\?|empty\?|nil\?|none\?)$/))) return (not ? 'has ' : 'no ') + words(last(m[1]));
    if ((m = p.match(/^(.+?)\.(present\?|any\?|exists\?)(\(.*\))?$/))) return (not ? 'no ' : 'has ') + words(last(m[1]));
    if ((m = p.match(/^(.+?)\s*(==|!=)\s*(.+)$/))) return `${words(last(m[1]))} ${m[2] === '==' ? 'is' : 'is not'} ${words(m[3]).replace(/^:/, '')}`;
    p = p.replace(/\(.*\)$/, '');
    const segs = p.split('.').map((x) => words(x));
    const s = segs.length > 1 ? `${segs.slice(0, -1).join(' ')} ${segs.at(-1)}` : segs[0];
    return (not ? 'not ' : '') + s;
  };
  const last = (x) => x.split('.').pop();
  const ors = c.split(/\s*\|\|\s*|\s+or\s+/);
  const txt = ors.map((o) => o.split(/\s*&&\s*|\s+and\s+/).map(part).join(', ')).join(' — or — ');
  return { text: txt.length > 90 ? txt.slice(0, 88) + '…' : txt, neg };
}

// Turn the story into region nodes: guards and if/else pairs become branches.
function normalize(xs) {
  const out = [];
  for (let i = 0; i < xs.length; i++) {
    const n = xs[i];
    if (n.t === 'step' && n.kind === 'guard' && (n.exits === 'return' || n.exits === 'throw')) {
      const c = humanCond(n.text);
      // "unless X then return": continue when X holds. "if X then return": stop when X holds.
      const stop = [{ t: 'end', text: n.exits === 'throw' ? n.sub.replace(/^raises /, 'Raise ') : 'Return without changes', raise: n.exits === 'throw', op: n.op }];
      let tail = xs.slice(i + 1), rescues = [];
      while (tail.length && tail.at(-1).t === 'block' && tail.at(-1).kind === 'rescue') rescues.unshift(tail.pop());
      const rest = normalize(tail);
      out.push({ t: 'branch', q: c.text, raw: n.text, op: n.op, yes: c.neg ? rest : stop, no: c.neg ? stop : rest });
      out.push(...normalize(rescues));
      return out;
    }
    if (n.t === 'block' && n.kind === 'if') {
      const nx = xs[i + 1];
      const pair = nx && nx.t === 'block' && nx.kind === 'if' && nx.dec === n.dec && nx.br !== n.br ? nx : null;
      const primary = n.br === 'else' && pair ? pair : n, other = pair ? (primary === n ? pair : n) : null;
      const c = humanCond(primary.label);
      const run = normalize(primary.children || []), alt = other ? normalize(other.children || []) : [];
      out.push({ t: 'branch', q: c.text, raw: primary.label, op: n.dec ?? n.op, yes: c.neg ? alt : run, no: c.neg ? run : alt });
      if (pair) i++;
      continue;
    }
    if (n.t === 'block') { out.push({ ...n, children: normalize(n.children || []) }); continue; }
    if (n.t === 'step' && (n.kind === 'call' || n.kind === 'spawn') && out.at(-1)?.t === 'step' && out.at(-1).target === n.target && out.at(-1).kind === n.kind) { out.at(-1).times = (out.at(-1).times || 1) + 1; continue; }
    if (n.t === 'step' && n.kind === 'unknown') {
      // consecutive unresolved operations collapse into one visible chip
      const prev = out.at(-1);
      if (prev?.t === 'unknowns') { prev.items.push(n); continue; }
      out.push({ t: 'unknowns', items: [n] });
      continue;
    }
    out.push(n.t === 'step' ? { ...n, times: 1 } : n);
  }
  return out;
}

// What a collapsed helper does, in a few words: the records it creates or
// changes and the components it reaches.
function effects(xs, acc = { objs: [], creates: new Set(), changes: new Set(), removes: new Set(), calls: new Set(), later: new Set(), ext: new Set() }) {
  for (const n of xs || []) {
    if (n.t === 'step' && n.kind === 'write' && n.model) { (n.creates ? acc.creates : n.removes ? acc.removes : acc.changes).add(shortModel(n.model)); if (n.creates && !acc.objs.some((o) => o.model === n.model)) acc.objs.push(n); }
    else if (n.t === 'step' && n.kind === 'call') acc.calls.add(shortName((n.target || '').split('#')[0]) || n.text);
    else if (n.t === 'step' && n.kind === 'spawn') acc.later.add(shortName((n.target || '').split('#')[0]) || n.text);
    else if (n.t === 'step' && n.kind === 'ext') acc.ext.add(n.text.split('::').slice(0, 1)[0]);
    effects(n.children, acc); effects(n.yes, acc); effects(n.no, acc);
  }
  return acc;
}
function effectText(xs, a = effects(xs)) {
  const p = [];
  if (a.changes.size) p.push(`saves ${[...a.changes].slice(0, 2).join(', ')}`);
  if (a.removes.size) p.push(`removes ${[...a.removes].slice(0, 2).join(', ')}`);
  if (a.calls.size) p.push(`uses ${[...a.calls].slice(0, 2).join(', ')}`);
  if (a.later.size) p.push(`later: ${[...a.later].slice(0, 2).join(', ')}`);
  if (a.ext.size && !p.length) p.push(`uses ${[...a.ext].slice(0, 1).join('')}`);
  return p.join(' · ');
}

const EVENT = (e) => String(e || '').replace(/_/g, ' ');

function nodeHTML(n, ctx, path) {
  const key = `${ctx.mid}|${path}`;
  const src = n.src ? ` data-src="${esc(n.src)}"` : '';
  switch (n.t) {
    case 'end':
      return `<div class="r-end ${n.raise ? 'raise' : ''}">${esc(n.text)}</div>`;
    case 'unknowns': {
      const t = n.items.map((x) => x.text).join('\n');
      return `<div class="r-unk" title="Not resolved by static analysis (kept visible):\n${esc(t)}">? ${n.items.length === 1 ? esc(n.items[0].text) : `${n.items.length} unresolved operations`}</div>`;
    }
    case 'branch': {
      const lane = (xs, cls, lbl, p) => `<div class="r-lane ${cls}"><div class="r-lh">${lbl}</div>${xs.length ? listHTML(xs, ctx, p) : '<div class="r-end quiet">nothing</div>'}</div>`;
      return `<div class="r-br" data-ports="op:${n.op}"><div class="r-q" title="${esc(n.raw)}">${ctx.gloss(n.q)}?</div><div class="r-lanes">${lane(n.yes, 'yes', 'yes', path + 'y')}${lane(n.no, 'no', 'no', path + 'n')}</div></div>`;
    }
    case 'block': {
      if (n.kind === 'helper') {
        const open = ctx.open.has(key);
        const A = ctx.ann(n.target);
        const title = A?.headline || words(shortName(n.target));
        const E = effects(n.children);
        const fx = effectText(n.children, E);
        // what it produces stays visible while collapsed: new records as data objects
        const objs = open ? '' : E.objs.slice(0, 3).map((w) => `<div class="r-obj mini"><div class="r-on"><span class="r-oi">＋</span>${ctx.gloss(shortModel(w.model))}<span class="r-ot">new record</span></div>${(w.fields || []).length ? `<div class="r-of">${w.fields.map(words).map(esc).join(' · ')}</div>` : ''}</div>`).join('');
        const reg = (n.registeredAs || []).map((r) => `<span class="r-cb" title="Rails also runs this ${esc(EVENT(r.event))} of every ${esc(r.model)}${r.if ? ` if ${esc(r.if)}` : ''}${r.unless ? ` unless ${esc(r.unless)}` : ''}">also ${esc(EVENT(r.event))}</span>`).join('');
        const head = `<div class="r-hh" data-act="rgToggle" data-arg="${esc(path)}" title="${esc(n.target)}: click to ${open ? 'collapse' : 'expand'}"><span class="r-tw">${open ? '▾' : '▸'}</span><span class="r-hn">${ctx.gloss(title)}${A?.headline ? '<span class="amark">✦</span>' : ''}</span><span class="r-hid">${esc(shortName(n.target))}</span>${reg}${!open && fx ? `<span class="r-fx">${esc(fx)}</span>` : ''}<span class="r-go" data-act="reveal" data-arg="${esc(n.target)}" title="Go to definition">↗</span></div>`;
        return `<div class="r-h ${open ? 'open' : ''}" data-ports="op:${n.op}">${head}${objs ? `<div class="r-out">${objs}</div>` : ''}${open ? `<div class="r-body">${listHTML(n.children, ctx, path + 'h')}</div>` : ''}</div>`;
      }
      const lbl = n.kind === 'loop' ? `for each ${esc(words(String(n.label || '').replace(/^for each\s+/, '').split(' in ')[0]))}`
        : n.kind === 'txn' ? 'all or nothing (transaction)'
        : n.kind === 'rescue' ? `if ${esc(shortModel(n.label))} is raised`
        : n.kind === 'commit' ? 'after the save commits'
        : esc(n.label || n.kind);
      const tip = n.kind === 'loop' ? ` title="${esc(n.label)}"` : '';
      if (n.kind === 'rescue' && !(n.children || []).some((c) => !(c.t === 'step' && c.kind === 'return'))) {
        const r = (n.children || [])[0];
        return `<div class="r-box k-rescue" data-ports="op:${n.op}"><div class="r-bl">${lbl}: stop${r && r.text ? `, return ${esc(r.text)}` : ''}</div></div>`;
      }
      return `<div class="r-box k-${n.kind}" data-ports="op:${n.op}"><div class="r-bl"${tip}>${n.kind === 'loop' ? '↻ ' : ''}${lbl}</div>${listHTML(n.children, ctx, path + 'b')}</div>`;
    }
    case 'step': return stepHTML(n, ctx, key, path, src);
  }
  return '';
}

function stepHTML(n, ctx, key, path, src) {
  const port = n.op != null ? ` data-ports="op:${n.op}"` : '';
  switch (n.kind) {
    case 'write': {
      const model = shortModel(n.model || n.text.split('.')[0]);
      const cbs = (n.inline || []).length + (n.commit || []).length;
      const open = ctx.open.has(key);
      const cbChip = cbs ? `<span class="r-cbn" data-act="rgToggle" data-arg="${esc(path)}" title="Callbacks this runs. Click to list them.">runs ${cbs} callback${cbs > 1 ? 's' : ''}</span>` : '';
      const skip = n.skipsCallbacks ? `<span class="r-skip" title="Bulk write: model callbacks and validations do not run">skips ${n.skipsCallbacks} callbacks</span>` : '';
      const list = open && cbs ? `<div class="r-cbl">${(n.inline || []).map((c) => `<div>${esc(c)}</div>`).join('')}${(n.commit || []).map((c) => `<div class="later" data-act="reveal" data-arg="${esc(c.target || '')}">after commit: ${esc(c.method)}</div>`).join('')}</div>` : '';
      if (n.creates) {
        const f = (n.fields || []).map(words);
        return `<div class="r-obj"${port}${src}><div class="r-on"><span class="r-oi">＋</span>${ctx.gloss(model)}<span class="r-ot">new record</span>${cbChip}</div>${f.length ? `<div class="r-of">${f.map(esc).join(' · ')}</div>` : ''}${list}</div>`;
      }
      const verb = n.removes ? 'removed' : n.bulk ? `updated in bulk` : /^update/.test(n.persist || '') ? 'updated' : 'saved';
      const f = (n.fields || []).map(words);
      return `<div class="r-st ${n.removes ? 'rm' : ''}"${port}${src}><span class="r-sd"></span>${ctx.gloss(model)} <b>${verb}</b>${f.length ? `<span class="r-sf">${f.slice(0, 3).map(esc).join(', ')}${f.length > 3 ? ` +${f.length - 3}` : ''}</span>` : ''}${cbChip}${skip}${list}</div>`;
    }
    case 'read':
      return `<div class="r-rd"${port} title="${esc(n.sub)}">reads ${esc(shortModel(n.text))}</div>`;
    case 'call': {
      const A = ctx.ann(n.target);
      return `<div class="r-call"${port} data-act="reveal" data-arg="${esc(n.target)}" title="${esc(n.target)}${n.sub ? `(${esc(n.sub)})` : ''}"><span class="r-arrow">→</span><span class="r-cn">${esc(shortName(n.target.split('#')[0]))}</span><span class="r-hid">${esc(words(shortName(n.target)))}</span>${n.times > 1 ? `<span class="r-ch">×${n.times}</span>` : ''}${A?.headline ? `<span class="r-ch">${ctx.gloss(A.headline)}</span>` : n.fx ? `<span class="r-ch">${esc(typeof n.fx === 'string' ? n.fx : '')}</span>` : ''}</div>`;
    }
    case 'spawn':
      return `<div class="r-call later"${port} data-act="reveal" data-arg="${esc(n.target || '')}" title="Runs later in a background job${n.sub ? `; passes ${esc(n.sub)}` : ''}"><span class="r-arrow">⇢</span><span class="r-cn">${esc(shortName((n.target || '').split('#')[0]) || n.text)}</span>${n.times > 1 ? `<span class="r-ch">×${n.times}</span>` : ''}<span class="r-ch">runs later</span></div>`;
    case 'ext':
      return `<div class="r-ext"${port} title="${esc(n.sub)}">uses ${esc(n.text)}</div>`;
    case 'emit':
      return `<div class="r-rd"${port}>announces ${esc(n.text)}</div>`;
    case 'throw':
      return `<div class="r-end raise"${port}>Raise ${esc(n.text)}</div>`;
    case 'return':
      return n.text && n.text !== 'nil' && n.text !== 'true' ? `<div class="r-ret"${port}>returns ${esc(n.text)}</div>` : '';
    case 'callback':
      return `<div class="r-rd"${port}>${esc(n.sub)}: ${esc(n.text)}</div>`;
    case 'guard':
      return `<div class="r-rd"${port}>${esc(n.text)}</div>`;
  }
  return `<div class="r-rd"${port}>${esc(n.text)}</div>`;
}

function listHTML(xs, ctx, path) {
  return xs.map((n, i) => nodeHTML(n, ctx, `${path}${i}.`)).join('');
}

// ctx: { mid, open:Set, ann(id) -> annotation|null, gloss(text) -> html, title, registeredAs }
export function regionHTML(story, ctx) {
  const xs = normalize(story || []);
  const reg = (ctx.registeredAs || []).map((r) => `<span class="r-cb" title="Rails runs this ${esc(EVENT(r.event))} of every ${esc(r.model)}">also runs ${esc(EVENT(r.event))}</span>`).join('');
  const mark = '<span class="amark" title="Written by Claude from the code">✦</span>';
  const pend = !ctx.title && ctx.pending ? '<div class="aipend"><span class="amark">✦</span>writing summary…</div>' : '';
  const title = pend + (ctx.title ? `<div class="r-title"><span class="ai">${ctx.gloss(ctx.title)}</span>${mark}${reg}</div>` : reg ? `<div class="r-title">${reg}</div>` : '');
  return `<div class="region">${title}${xs.length ? listHTML(xs, ctx, '') : '<div class="r-end quiet">no behavior found</div>'}</div>`;
}

// How many side-by-side lanes the region needs at its widest point: the card
// widens with branch nesting instead of squeezing lanes into slivers.
export function regionSpan(story) {
  const span = (xs) => Math.max(1, ...(xs || []).map((n) => n.t === 'branch' ? (n.yes.length ? span(n.yes) : 0.4) + (n.no.length ? span(n.no) : 0.4) : n.t === 'block' ? span(n.children) : 1));
  return span(normalize(story || []));
}
