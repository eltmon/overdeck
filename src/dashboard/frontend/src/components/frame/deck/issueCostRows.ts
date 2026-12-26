/**
 * The page's one reader of `GET /api/costs/by-issue`, and what one agent cost
 * according to it (PAN-7320). A leaf: a sidebar agent row imports it, so it
 * imports nothing that leads back to the row.
 */

import { useQuery } from '@tanstack/react-query';
import { createListReader } from '../../../lib/listDeltaFetch';

export interface IssueCostEntry {
  issueId: string;
  totalCost: number;
  byModel: Record<string, { cost: number; tokens: number }>;
  byStage: Record<string, { cost: number; tokens: number }>;
  /** US dollars by agent id; absent when none of the issue's agents has a cost. */
  agentCosts?: Record<string, number>;
}

/** Every issue's cost; after the first read, only the issues that changed are downloaded (PAN-7177). */
export const fetchCostsByIssue = createListReader<IssueCostEntry>({
  path: '/api/costs/by-issue',
  keyOf: (row) => row.issueId,
  rowsOf: (body) => (body as { issues?: IssueCostEntry[] } | null)?.issues ?? [],
  failure: 'Failed to fetch costs',
});

/** What `agentId` has cost so far. A row never asks: it reads what the left column's `useIssueCosts` loaded. */
export function useAgentCost(issueId: string | undefined, agentId: string): number | undefined {
  const { data } = useQuery({
    queryKey: ['costs-by-issue'],
    queryFn: fetchCostsByIssue,
    enabled: false,
    select: (rows) => rows.find((row) => row.issueId === issueId?.toUpperCase())?.agentCosts?.[agentId],
  });
  return data;
}
