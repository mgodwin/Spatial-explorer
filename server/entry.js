// Entry points, language-agnostic core + framework adapters.
//
// Core (needs only the IR call graph): walk callers backwards from a method until
// reaching a ROOT: code that nothing in the index calls (so it is invoked from
// outside: a router, a CLI, a test, dynamic dispatch), or a hand-off edge the IR
// already marks (lifecycle CALLBACK = framework hook). SPAWN edges are walked
// through, and entries reached across one are marked async.
// Adapters never change the walk; they only LABEL roots (e.g. an HTTP route).

const owner = (mid) => mid.split(/[#.]/)[0];

// ---- adapters -------------------------------------------------------------
const snake = (s) => s.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
const VERB = { index: 'GET', show: 'GET', new: 'GET', edit: 'GET', create: 'POST', update: 'PATCH', destroy: 'DELETE' };
export const ADAPTERS = [
  { // Any language: the indexer read the route/registration itself (urls.py, router.post(...), mux.HandleFunc(...))
    name: 'declared',
    label(idx, id) {
      const r = idx.methods.get(id)?.route;
      return r ? { kind: r.kind || 'http', text: r.text } : null;
    },
  },
  { // Rails: controller actions are routed by resource convention (not read from routes.rb)
    name: 'rails',
    label(idx, id) {
      const e = idx.entities.get(owner(id));
      const [cls, act] = id.split('#');
      if (e?.lane === 'http' && idx.methods.get(id)?.visibility !== 'public') return { kind: 'filter', text: 'request filter', weak: true };
      if (e?.lane === 'http' && cls.endsWith('Controller') && act) {
        const base = '/' + cls.replace(/Controller$/, '').split('::').map(snake).join('/');
        const member = ['show', 'edit', 'update', 'destroy'].includes(act);
        const path = VERB[act] ? base + (member ? '/:id' : '') + (act === 'new' || act === 'edit' ? `/${act}` : '') : `${base}/${act}`;
        return { kind: 'http', text: `${VERB[act] || ''} ${path}`.trim(), convention: true };
      }
      if (e?.lane === 'view') return { kind: 'view', text: 'from templates', weak: true };
      if (e?.lane === 'job' && /#perform$/.test(id)) return { kind: 'job', text: /^Scheduler::/.test(cls) ? 'scheduled' : 'background job' };
      if (/CLI/.test(cls)) return { kind: 'cli', text: 'command line' };
      if (e?.lane === 'mail') return { kind: 'mail', text: 'mailer' };
      return null;
    },
  },
];

// ---- core -----------------------------------------------------------------
export function entryPoints(idx, mid, { maxDepth = 8, max = 16 } = {}) {
  const label = (id) => { for (const a of ADAPTERS) { const l = a.label(idx, id); if (l) return { ...l, adapter: a.name }; } return null; };
  const out = [], seen = new Set([mid]);
  let frontier = [{ id: mid, via: [], async: false }];
  for (let d = 0; d < maxDepth && frontier.length && out.length < max; d++) {
    const next = [];
    for (const { id, via, async } of frontier) {
      const cs = idx.callers.get(id) || [];
      if (!cs.length) { if (d > 0) out.push({ entry: id, how: 'root', async, via: via.slice(1), label: label(id) }); continue; }
      for (const c of cs) {
        if (out.length >= max) break;
        if (c.from.endsWith('::lifecycle')) { out.push({ entry: c.from, how: 'callback', async, event: c.event, via: [...via, id].slice(1), label: { kind: 'callback', text: `on ${c.event} of ${owner(c.from)}` } }); continue; }
        if (seen.has(c.from)) continue;
        seen.add(c.from);
        // SPAWN is an async hand-off: keep walking to the origin, but remember it
        next.push({ id: c.from, via: [...via, id], async: async || c.k === 'SPAWN' });
      }
    }
    frontier = next;
  }
  // Strong entries first (routes, jobs, CLI), then unlabeled roots and callbacks.
  // Weak roots exist only because their real caller is not indexed (templates call
  // view helpers; the framework runs controller filters); they are kept only when
  // nothing stronger reaches this code.
  const rank = (e) => (e.label?.weak ? 3 : e.label?.kind === 'http' && !e.label.weak ? 0 : e.label ? 1 : 2);
  out.sort((a, b) => rank(a) - rank(b) || a.via.length - b.via.length);
  return out.some((e) => rank(e) < 3) ? out.filter((e) => rank(e) < 3) : out;
}
