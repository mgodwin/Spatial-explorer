// Stress test: the visible diagram for a behavioral change should not grow with
// unrelated code, and a hidden dependency (a callback added via a concern) must be found.
// Usage: node test/stress.mjs   (expects repos shop and shop-noise in repos.json)
import { getIndex } from '../server/server.js';
import { semanticDiff } from '../server/diff.js';
import { execFileSync } from 'node:child_process';

const out = [];
for (const repo of ['shop', 'shop-noise']) {
  const t0 = Date.now();
  const [b, h, l] = await Promise.all([getIndex(repo, 'HEAD~2'), getIndex(repo, 'HEAD~1'), getIndex(repo, 'HEAD')]);
  const ms = Date.now() - t0;
  const dir = h.data.root;
  const files = (rev1, rev2) => execFileSync('git', ['-C', dir, 'diff', '--name-only', rev1, rev2]).toString().trim().split('\n');
  const d1 = semanticDiff(b, h, files(b.sha, h.sha));
  const d2 = semanticDiff(h, l, files(h.sha, l.sha));
  // what the PR view materializes: significant methods + their targets + affected (same policy as the client)
  const shown = new Set();
  for (const d of Object.values(d1.methods).filter((x) => x.status !== 'moved').sort((x, y) => y.significance - x.significance).slice(0, 10)) {
    shown.add(d.id);
    for (const c of d.changes) { if (c.target && (c.cat === 'async' || c.cat === 'path')) shown.add(c.target); if (c.movedTo) shown.add(c.movedTo.method); }
  }
  Object.keys(d1.affected).forEach((x) => shown.add(x));
  // hidden dependency: does persisting an Order in mark_paid! now reach the concern's callback?
  const mp = l.methodFull('Order#mark_paid!');
  const reached = Object.values(mp.lifecycle).flat().map((c) => `${c.event}:${c.target}`);
  const order = l.entities.get('Order');
  out.push({
    repo, methods: h.data.stats.methods, order_members: order.members.length, order_assocs: order.rails.associations.length,
    index_ms_3_revs: ms, pr_visible_methods: shown.size, pr_visible: [...shown].join(' '),
    pr_change_cats: d1.summary.categories, loyalty_class_change: (d2.classChanges.Order || []).map((c) => c.what + ' ' + (c.after || '')).join('; '),
    loyalty_affected: Object.keys(d2.affected).join(' '), mark_paid_lifecycle: reached.join(' '),
  });
}
console.table(out.map(({ pr_visible, ...r }) => ({ ...r, pr_change_cats: JSON.stringify(r.pr_change_cats) })));
for (const r of out) console.log(r.repo, 'PR shows:', r.pr_visible);
const [a, b] = out;
const ok = a.pr_visible === b.pr_visible && b.mark_paid_lifecycle.includes('LoyaltyPoints#award_points') && b.loyalty_affected.includes('Order#mark_paid!');
console.log(ok ? 'PASS: diagram size invariant under noise; hidden callback dependency discovered' : 'FAIL');
process.exit(ok ? 0 : 1);
