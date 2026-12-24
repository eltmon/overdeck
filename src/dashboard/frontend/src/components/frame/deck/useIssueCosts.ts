/**
 * useIssueCosts — aggregated cost per issue for the issue tree and project
 * overview (PAN-5293 §6.1, moved from CommandDeck/index.tsx). Keys are stored
 * both as given and lowercased.
 */

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { createListReader } from '../../../lib/listDeltaFetch';
import type { IssueCostBreakdown } from '../../CommandDeck/ProjectOverview';

interface IssueCostEntry {
  issueId: string;
  totalCost: number;
  byModel: IssueCostBreakdown['byModel'];
  byStage: IssueCostBreakdown['byStage'];
}

/** Every issue's cost; after the first read, only the issues that changed are downloaded (PAN-7177). */
export const fetchCostsByIssue = createListReader<IssueCostEntry>({
  path: '/api/costs/by-issue',
  keyOf: (row) => row.issueId,
  rowsOf: (body) => (body as { issues?: IssueCostEntry[] } | null)?.issues ?? [],
  failure: 'Failed to fetch costs',
});

export interface IssueCosts {
  issueCosts: Record<string, number>;
  issueCostDetails: Record<string, IssueCostBreakdown>;
}

export function useIssueCosts(): IssueCosts {
  const { data: costData } = useQuery({
    queryKey: ['costs-by-issue'],
    queryFn: fetchCostsByIssue,
    refetchInterval: 60_000,
  });

  // Map aggregated costs per issue for the project tree sidebar and project overview.
  return useMemo(() => {
    const costs: Record<string, number> = {};
    const detailsByIssue: Record<string, IssueCostBreakdown> = {};

    for (const entry of costData ?? []) {
      costs[entry.issueId] = entry.totalCost;
      costs[entry.issueId.toLowerCase()] = entry.totalCost;

      const details: IssueCostBreakdown = {
        byModel: entry.byModel ?? {},
        byStage: entry.byStage ?? {},
      };
      detailsByIssue[entry.issueId] = details;
      detailsByIssue[entry.issueId.toLowerCase()] = details;
    }

    return { issueCosts: costs, issueCostDetails: detailsByIssue };
  }, [costData]);
}
