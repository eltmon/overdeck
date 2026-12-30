/**
 * The merge batch of each issue (PAN-1779). One shared query: its key also
 * belongs to `PageStatusSync`, which refreshes it when a batch changes.
 */
import { useQuery } from '@tanstack/react-query';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { pauseAfterFailure } from '../../lib/readAgain';

export interface UatTrainMembership { name: string; status: string; order: number; total: number }

interface MemberGeneration { name: string; status: string; members?: Array<{ issueId: string; mergeOrder: number }> }

async function readGenerations(): Promise<MemberGeneration[]> {
  const res = await fetch('/api/merge-train/generations?view=members');
  if (!res.ok) throw new Error(`Could not read the merge batches (HTTP ${res.status})`);
  // PAN-1696: one entry per project. Members are project-scoped and the map is by issue ID, so every chain can go into one list.
  return ((await res.json()) as Array<{ generations?: MemberGeneration[] }>).flatMap((entry) => entry.generations ?? []);
}

/** By the issue ID in capitals. */
export function useUatTrainMembership(): Map<string, UatTrainMembership> {
  const polling = usePageStatusPolling('mergeTrain', 60_000);
  const { data } = useQuery({
    queryKey: ['uat-generations'],
    queryFn: readGenerations,
    staleTime: 30_000,
    ...polling,
    ...pauseAfterFailure(polling.refetchInterval),
  });
  const map = new Map<string, UatTrainMembership>();
  const generations = Array.isArray(data) ? data : [];
  for (const generation of generations) {
    const members = generation.members ?? [];
    for (const member of members) {
      const key = member.issueId.toUpperCase();
      if (!map.has(key)) map.set(key, { name: generation.name, status: generation.status, order: member.mergeOrder, total: members.length });
    }
  }
  return map;
}
