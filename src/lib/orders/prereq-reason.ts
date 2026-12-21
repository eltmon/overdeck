/**
 * PAN-6398 FR-9: why one order-book item waits for another.
 *
 * A prereq is a `dependency` when the sequence holds an enforced `unblocks`
 * edge from the prereq to the issue, or to an epic that contains the issue at
 * any depth. Otherwise it is a `zone` prereq when both issues share a conflict
 * zone (the first shared zone in catalog order wins). Otherwise there is no
 * known reason.
 *
 * The epic-from-book planner and the Orders page share this one function. It
 * imports only the backlog types and `epicMembers`, so the frontend can import
 * it (`pickup.ts` pulls in `fs` and cannot be).
 */
import { epicMembers } from '../backlog/sequence-canonical.js';
import { isEnforcedEdge, type SequenceEdge, type SequenceZone } from '../backlog/types.js';

export type PrereqReason = { kind: 'dependency' } | { kind: 'zone'; zone: string; zoneTitle: string };

export interface PrereqReasonInput {
  edges: readonly SequenceEdge[];
  zones: readonly Pick<SequenceZone, 'id' | 'title'>[];
  /** Effective zone ids of an issue (upper-case id); [] when unknown. */
  effectiveZones: (issue: string) => readonly string[];
}

export type PrereqReasoner = (prereq: string, issue: string) => PrereqReason | null;

export function buildPrereqReasoner(input: PrereqReasonInput): PrereqReasoner {
  const upper = (id: string): string => id.toUpperCase();
  const edges = input.edges.map((e) => ({ ...e, from: upper(e.from), to: upper(e.to) }));
  const members = epicMembers(edges);

  // prereq -> every issue it blocks, directly or through an epic that contains it.
  const blocks = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!isEnforcedEdge(e)) continue;
    let set = blocks.get(e.from);
    if (!set) blocks.set(e.from, (set = new Set()));
    set.add(e.to);
    for (const member of members.get(e.to) ?? []) set.add(member);
  }

  return (prereq, issue) => {
    const p = upper(prereq);
    const i = upper(issue);
    if (blocks.get(p)?.has(i)) return { kind: 'dependency' };

    const prereqZones = new Set(input.effectiveZones(p));
    if (prereqZones.size === 0) return null;
    const issueZones = new Set(input.effectiveZones(i));
    for (const zone of input.zones) {
      if (prereqZones.has(zone.id) && issueZones.has(zone.id)) {
        return { kind: 'zone', zone: zone.id, zoneTitle: zone.title || zone.id };
      }
    }
    return null;
  };
}

/** "PAN-P (dependency)", "PAN-P (same area: Connect Worker)" or "PAN-P". */
export function prereqLabel(prereq: string, reason: PrereqReason | null): string {
  if (reason?.kind === 'dependency') return `${prereq} (dependency)`;
  if (reason?.kind === 'zone') return `${prereq} (same area: ${reason.zoneTitle})`;
  return prereq;
}
