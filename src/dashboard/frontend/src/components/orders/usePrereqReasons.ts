/**
 * PAN-6398 D-9: the Orders page says why an item waits for a prereq. The
 * reasons come from the backlog sequence (edges, zone catalog and each node's
 * effective zones, all computed server-side) through the same pure function
 * the epic-to-book planner uses. The query is shared with the Backlog and Home
 * pages. Until it answers, or when it fails, the reasoner is null and the row
 * notes keep their plain `after PAN-P` text.
 */
import { useQuery } from '@tanstack/react-query';

import type { SequenceEdge } from '../../../../../lib/backlog/types.js';
import { buildPrereqReasoner, type PrereqReasoner } from '../../../../../lib/orders/prereq-reason.js';
import type { SequenceResponse } from '../backlog/BacklogDAG';
import { fetchBacklogSequence } from '../backlog/list/useProjectBacklog';

export function prereqReasonerFromSequence(data: SequenceResponse): PrereqReasoner {
  const zonesByIssue = new Map(
    data.nodes.map((node) => [node.issueId.toUpperCase(), (node.effectiveZones ?? []).map((entry) => entry.zone)]),
  );
  return buildPrereqReasoner({
    edges: data.edges as SequenceEdge[],
    zones: data.zones ?? [],
    effectiveZones: (issue) => zonesByIssue.get(issue.toUpperCase()) ?? [],
  });
}

export function usePrereqReasoner(): PrereqReasoner | null {
  const { data } = useQuery({ queryKey: ['backlog-sequence'], queryFn: fetchBacklogSequence, staleTime: 60_000 });
  return data ? prereqReasonerFromSequence(data) : null;
}
