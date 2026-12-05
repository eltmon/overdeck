/**
 * The Usage page's spend data (PAN-6056): `GET /api/usage/spend` for the
 * period, providers and machines. No polling (NFR-4): it loads on open, on a
 * filter change and on Refresh.
 */
import { useQuery } from '@tanstack/react-query';

import type { UsagePeriod, UsageSpendAnswer, WindowIssue } from './usageTypes';

export const USAGE_SPEND_QUERY_KEY = 'usage-spend';
/** The `GET /api/costs/summary` query the Cost view's week and today figures read. */
export const COSTS_SUMMARY_QUERY_KEY = 'costs-summary';

export async function fetchUsageSpend(period: UsagePeriod, providers: readonly string[], machines: readonly string[]): Promise<UsageSpendAnswer> {
  const query = new URLSearchParams({ period });
  if (providers.length > 0) query.set('providers', providers.join(','));
  if (machines.some((id) => id !== 'self')) query.set('machines', machines.join(','));
  const res = await fetch(`/api/usage/spend?${query.toString()}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<UsageSpendAnswer>;
}

export function useUsageSpend(period: UsagePeriod, providers: readonly string[], machines: readonly string[], enabled = true) {
  return useQuery({
    queryKey: [USAGE_SPEND_QUERY_KEY, period, [...providers].sort().join(','), [...machines].sort().join(',')],
    queryFn: () => fetchUsageSpend(period, providers, machines),
    enabled,
    staleTime: 60_000,
  });
}

export async function fetchWindowIssues(accountKeys: readonly string[], since: string, limit = 3): Promise<WindowIssue[]> {
  const query = new URLSearchParams({ accountKeys: accountKeys.join(','), since, limit: String(limit) });
  const res = await fetch(`/api/usage/window-issues?${query.toString()}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { issues: WindowIssue[] }).issues;
}
