// Pure helpers shared by the client and the unit tests (no DOM access).

// An edge's identity includes its ports: two calls from different call sites,
// or two fields flowing back, are different relationships even between the
// same pair of methods.
export const edgeKey = (e) => `${e.from}|${e.fp || ''}|${e.to}|${e.tp || ''}|${e.kind}|${e.label || ''}`;

// pairs: [edge, status]. Keeps the first of each identical edge; if the same
// edge shows up with conflicting statuses it becomes 'same'.
export function dedupEdges(pairs) {
  const byKey = new Map();
  for (const [e, st] of pairs) {
    const k = edgeKey(e);
    if (!byKey.has(k)) byKey.set(k, { ...e, st });
    else if (byKey.get(k).st !== st) byKey.get(k).st = 'same';
  }
  return [...byKey.values()];
}

// Which changed methods to put on the canvas when a PR opens. Every method with
// a significant change is included (a reviewer missing a change is worse than
// a busier canvas); only past a generous limit do the rest go to overflow,
// which the panel lists and can reveal.
export const SIGNIFICANT_SEV = 3;
export function prSeed(diff, limit = 60) {
  const all = Object.values(diff.methods).filter((d) => d.status !== 'moved')
    .sort((a, b) => b.significance - a.significance || a.id.localeCompare(b.id));
  const significant = (d) => d.status === 'added' || d.status === 'removed' || (d.changes || []).some((c) => c.sev >= SIGNIFICANT_SEV);
  const sig = all.filter(significant), rest = all.filter((d) => !significant(d));
  const methods = sig.slice(0, limit).map((d) => d.id);
  // fill any remaining room with minor changes, so small PRs show everything
  for (const d of rest) if (methods.length < Math.min(limit, 12)) methods.push(d.id);
  const shown = new Set(methods);
  return { methods, overflow: all.filter((d) => !shown.has(d.id)).map((d) => d.id) };
}
