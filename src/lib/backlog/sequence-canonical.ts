import { SEQUENCE_VERSION, compareIssueIds, isEnforcedEdge, withDependsOnMirror } from './types.js';
import type { SequenceDoc, SequenceEdge, SequenceZone, ZoneMembership } from './types.js';

/** PAN-6394 D-8: thrown by canonicalizeSequence when the enforced edges contain a cycle. */
export class SequenceCycleError extends Error {
  readonly cycle: string[];
  constructor(cycle: string[]) {
    super(`dependency cycle: ${cycle.join(' \u2192 ')}`);
    this.name = 'SequenceCycleError';
    this.cycle = cycle;
  }
}

function rotateToLowest(cycle: readonly string[]): string[] {
  const loop = cycle.slice(0, -1);
  let minIdx = 0;
  for (let i = 1; i < loop.length; i++) {
    if (compareIssueIds(loop[i]!, loop[minIdx]!) < 0) minIdx = i;
  }
  const rotated = [...loop.slice(minIdx), ...loop.slice(0, minIdx)];
  return [...rotated, rotated[0]!];
}

/**
 * PAN-6394 D-8: a cycle through the enforced `unblocks` edges, or null. Start
 * nodes and each node's neighbours are visited in compareIssueIds order, so
 * the result is deterministic. The returned cycle is rotated to start (and
 * end) at its lowest issue number; a self edge returns [A, A].
 */
export function findDependencyCycle(edges: readonly SequenceEdge[]): string[] | null {
  const adjacency = new Map<string, string[]>();
  const ids = new Set<string>();
  for (const e of edges) {
    if (!isEnforcedEdge(e)) continue;
    ids.add(e.from);
    ids.add(e.to);
    let list = adjacency.get(e.from);
    if (!list) adjacency.set(e.from, (list = []));
    list.push(e.to);
  }
  for (const list of adjacency.values()) list.sort(compareIssueIds);

  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];

  function visit(node: string): string[] | null {
    state.set(node, 'visiting');
    path.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const nextState = state.get(next);
      if (nextState === 'visiting') {
        const idx = path.indexOf(next);
        return [...path.slice(idx), next];
      }
      if (nextState !== 'done') {
        const found = visit(next);
        if (found) return found;
      }
    }
    path.pop();
    state.set(node, 'done');
    return null;
  }

  for (const id of [...ids].sort(compareIssueIds)) {
    if (state.get(id) === 'done') continue;
    const found = visit(id);
    if (found) return rotateToLowest(found);
  }
  return null;
}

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

function sortZoneCatalog(zones: readonly SequenceZone[]): SequenceZone[] {
  return [...zones].sort((a, b) => a.id.localeCompare(b.id));
}

function sortZoneMemberships(zones: readonly ZoneMembership[]): ZoneMembership[] {
  return [...zones].sort((a, b) => a.zone.localeCompare(b.zone) || a.source.localeCompare(b.source));
}

/**
 * PAN-6394 D-1: the canonical form every write-door call produces, on both
 * the sequencer path and the operator-edit path, in this order:
 * (c) drop a non-operator duplicate of an operator edge; (d) drop a
 * non-operator unblocks edge with a dangling endpoint; (d2) FR-30, drop a
 * non-operator unblocks edge between an epic and its own member; (e) drop a
 * node zone entry naming a zone missing from the catalog, then sort the
 * zone catalog and each node's zones so the written bytes never depend on
 * submission order (same rationale as the node/edge sort in sequence-io.ts's
 * renderSequenceMd; canonicalize-sequence.ac5); then refuse a cycle in the
 * enforced edges (D-8) — nothing has been written yet; (f) renumber ranks
 * 1..N; (g) rewrite the dependsOn mirror and set version 2.
 *
 * @throws {SequenceCycleError} when the enforced edges contain a cycle.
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

  // (e) drop a node zone entry that names a zone missing from the catalog,
  // then sort the catalog and every node's zones for canonical byte order.
  const zoneIds = new Set(doc.zones.map((z) => z.id));
  const sortedZones = sortZoneCatalog(doc.zones);
  const nodes = doc.nodes.map((n) => ({ ...n, zones: sortZoneMemberships(n.zones.filter((z) => zoneIds.has(z.zone))) }));

  // D-8: refuse a cycle in the enforced edges whose endpoints are both
  // nodes — a dangling operator edge through an issue that left the
  // sequence (e.g. closed) blocks nothing and must not force a refusal.
  // The merged document is what's checked, so a prior operator edge plus a
  // new AI edge closing a loop is caught. Nothing has been written yet.
  const cycle = findDependencyCycle(edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to)));
  if (cycle) throw new SequenceCycleError(cycle);

  // (f) renumber ranks: sort by rank, then score desc, then issue id, and
  // assign 1..N by position so ranks stay unique even if an issue is listed
  // twice.
  const ranked = [...nodes]
    .sort((a, b) => a.rank - b.rank || b.score - a.score || compareIssueIds(a.issue, b.issue))
    .map((n, i) => ({ ...n, rank: i + 1 }));

  // (g) rewrite the dependsOn mirror and set version 2.
  return { ...doc, version: SEQUENCE_VERSION, zones: sortedZones, nodes: withDependsOnMirror(ranked, edges), edges };
}
