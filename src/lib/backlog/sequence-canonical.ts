import { SEQUENCE_VERSION, compareIssueIds, withDependsOnMirror } from './types.js';
import type { SequenceDoc, SequenceEdge, SequenceZone } from './types.js';

/**
 * Epic -> every member reached over one or more `contains` edges, at any
 * depth. A repeated id ends a `contains` loop instead of recursing forever.
 */
export function epicMembers(edges: readonly SequenceEdge[]): Map<string, Set<string>> {
  const children = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.type !== 'contains') continue;
    let set = children.get(e.from);
    if (!set) children.set(e.from, (set = new Set()));
    set.add(e.to);
  }

  const result = new Map<string, Set<string>>();
  for (const epic of children.keys()) {
    const members = new Set<string>();
    const stack = [...(children.get(epic) ?? [])];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (members.has(id)) continue;
      members.add(id);
      for (const child of children.get(id) ?? []) stack.push(child);
    }
    result.set(epic, members);
  }
  return result;
}

/**
 * PAN-6394 D-2/D-3: on the sequencer path, when the prior file parsed, carry
 * operator-owned state forward from the prior file only — never from the
 * submission — so an operator edit made mid-pass is never echoed back by a
 * pass that started before it and finishes after. Call this before
 * canonicalizeSequence.
 *
 * - Edges: the prior operator edges (including dismissed ones), then the
 *   submission's non-operator edges.
 * - Catalog: the prior operator zones; then the submission's ai-inferred
 *   zones whose id is not already present; then prior ai-inferred zones
 *   that a kept operator zone entry names and that are not already present
 *   (D-3), so a pass that omits a zone never deletes an operator's entry
 *   for it through the catalog-membership check in canonicalizeSequence.
 * - Node zones: the prior node's operator entries, then the submission's
 *   ai-inferred entries. Both may name the same zone, so a cleared operator
 *   entry brings the AI guess back at once.
 */
export function mergeOperatorState(prior: SequenceDoc, doc: SequenceDoc): SequenceDoc {
  const priorOperatorEdges = prior.edges.filter((e) => e.source === 'operator');
  const submissionNonOperatorEdges = doc.edges.filter((e) => e.source !== 'operator');
  const edges = [...priorOperatorEdges, ...submissionNonOperatorEdges];

  const priorOperatorZones = prior.zones.filter((z) => z.source === 'operator');
  const zoneIds = new Set(priorOperatorZones.map((z) => z.id));
  const zones: SequenceZone[] = [...priorOperatorZones];
  for (const z of doc.zones) {
    if (z.source === 'ai-inferred' && !zoneIds.has(z.id)) {
      zones.push(z);
      zoneIds.add(z.id);
    }
  }
  const keptOperatorZoneNames = new Set<string>();
  for (const n of prior.nodes) {
    for (const zm of n.zones) {
      if (zm.source === 'operator') keptOperatorZoneNames.add(zm.zone);
    }
  }
  const priorZonesById = new Map(prior.zones.map((z) => [z.id, z]));
  for (const name of keptOperatorZoneNames) {
    if (zoneIds.has(name)) continue;
    const z = priorZonesById.get(name);
    if (z?.source === 'ai-inferred') {
      zones.push(z);
      zoneIds.add(name);
    }
  }

  const priorNodeMap = new Map(prior.nodes.map((n) => [n.issue, n]));
  const nodes = doc.nodes.map((n) => {
    const priorOperatorZoneEntries = (priorNodeMap.get(n.issue)?.zones ?? []).filter((z) => z.source === 'operator');
    const submissionAiZoneEntries = n.zones.filter((z) => z.source === 'ai-inferred');
    return { ...n, zones: [...priorOperatorZoneEntries, ...submissionAiZoneEntries] };
  });

  return { ...doc, zones, nodes, edges };
}

/**
 * PAN-6394 D-1: the canonical form every write-door call produces, on both
 * the sequencer path and the operator-edit path, in this order:
 * (c) drop a non-operator duplicate of an operator edge; (d) drop a
 * non-operator unblocks edge with a dangling endpoint; (d2) FR-30, drop a
 * non-operator unblocks edge between an epic and its own member; (e) drop a
 * node zone entry naming a zone missing from the catalog; (f) renumber
 * ranks 1..N; (g) rewrite the dependsOn mirror and set version 2.
 */
export function canonicalizeSequence(doc: SequenceDoc): SequenceDoc {
  const nodeIds = new Set(doc.nodes.map((n) => n.issue));

  // (c) drop a non-operator edge with the same from/to/type as an operator edge.
  const operatorKeys = new Set(
    doc.edges.filter((e) => e.source === 'operator').map((e) => `${e.from}\u0000${e.to}\u0000${e.type}`),
  );
  let edges = doc.edges.filter(
    (e) => e.source === 'operator' || !operatorKeys.has(`${e.from}\u0000${e.to}\u0000${e.type}`),
  );

  // (d) drop a non-operator unblocks edge whose from or to is not a node.
  edges = edges.filter(
    (e) => e.source === 'operator' || e.type !== 'unblocks' || (nodeIds.has(e.from) && nodeIds.has(e.to)),
  );

  // (d2) FR-30: drop a non-operator unblocks edge between an epic and its own member.
  const members = epicMembers(edges);
  edges = edges.filter((e) => {
    if (e.source === 'operator' || e.type !== 'unblocks') return true;
    if (members.get(e.from)?.has(e.to)) return false;
    if (members.get(e.to)?.has(e.from)) return false;
    return true;
  });

  // (e) drop a node zone entry that names a zone missing from the catalog.
  const zoneIds = new Set(doc.zones.map((z) => z.id));
  const nodes = doc.nodes.map((n) => ({ ...n, zones: n.zones.filter((z) => zoneIds.has(z.zone)) }));

  // (f) renumber ranks: sort by rank, then score desc, then issue id, and
  // assign 1..N by position so ranks stay unique even if an issue is listed
  // twice.
  const ranked = [...nodes]
    .sort((a, b) => a.rank - b.rank || b.score - a.score || compareIssueIds(a.issue, b.issue))
    .map((n, i) => ({ ...n, rank: i + 1 }));

  // (g) rewrite the dependsOn mirror and set version 2.
  return { ...doc, version: SEQUENCE_VERSION, nodes: withDependsOnMirror(ranked, edges), edges };
}
