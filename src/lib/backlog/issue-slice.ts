/**
 * PAN-8032 D-1: the answer of `GET /api/backlog/sequence`, cut to one issue. It
 * keeps what `buildBacklogIndex` and `whyNotRunning` in the browser read for
 * that issue, so an issue view says the same as the Backlog page without the
 * whole sequence. The facts are computed on the whole document before the cut.
 * Pure.
 */

export interface SequenceBody {
  nodes: ReadonlyArray<{ issueId: string; blockers?: readonly string[]; heldZones?: ReadonlyArray<{ holder: string }> }>;
  edges: ReadonlyArray<{ from: string; to: string; type: string; dismissed?: boolean }>;
  unranked?: ReadonlyArray<{ issueId: string }>;
}

const upper = (id: string): string => id.toUpperCase();

/** The issue, and every epic that contains it, also through another epic. */
function withEpics(edges: SequenceBody['edges'], issue: string): Set<string> {
  const parents = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.type !== 'contains' || edge.dismissed) continue;
    parents.set(upper(edge.to), [...(parents.get(upper(edge.to)) ?? []), upper(edge.from)]);
  }
  // A Set also visits what is added while it runs, and an epic only once.
  const found = new Set([issue]);
  for (const id of found) for (const epic of parents.get(id) ?? []) found.add(epic);
  return found;
}

/** An issue in neither list gives empty lists. IDs compare without case. */
export function sliceSequenceForIssue<T extends SequenceBody>(body: T, issue: string): T {
  const id = upper(issue);
  const targets = withEpics(body.edges, id);
  const own = body.nodes.find((node) => upper(node.issueId) === id);
  const unranked = body.unranked?.filter((entry) => upper(entry.issueId) === id);
  if (!own && !unranked?.length) return { ...body, nodes: [], edges: [], ...(unranked ? { unranked } : {}) };
  const kept = new Set([
    ...targets,
    ...(own?.blockers ?? []).map(upper),
    ...(own?.heldZones ?? []).map((held) => upper(held.holder)),
    ...body.edges.filter((edge) => edge.type === 'unblocks' && !edge.dismissed && targets.has(upper(edge.to))).map((edge) => upper(edge.from)),
    ...body.nodes.filter((node) => node.blockers?.some((blocker) => upper(blocker) === id)).map((node) => upper(node.issueId)),
  ]);
  const nodes = body.nodes.filter((node) => kept.has(upper(node.issueId)));
  const present = new Set([id, ...nodes.map((node) => upper(node.issueId))]);
  return {
    ...body,
    nodes,
    // A dismissed edge stays without its other end: it decides what Undo writes.
    edges: body.edges.filter((edge) => (present.has(upper(edge.from)) && present.has(upper(edge.to))) || (edge.dismissed && targets.has(upper(edge.to)))),
    ...(unranked ? { unranked } : {}),
  };
}
