import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { XBriefDocument } from './types';

/**
 * An issue's plan, or `null` when it has none. Every reader of `['plan', issueId]` must use this
 * hook: they share one cache entry, so a reader with its own idea of "no plan" breaks the others (PAN-7243).
 */
export function usePlanQuery(issueId: string): UseQueryResult<XBriefDocument | null> {
  return useQuery<XBriefDocument | null>({
    queryKey: ['plan', issueId],
    queryFn: async () => {
      const res = await fetch(`/api/workspaces/${issueId}/plan`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`plan fetch failed: ${res.status}`);
      return res.json();
    },
    staleTime: 60_000,
  });
}
