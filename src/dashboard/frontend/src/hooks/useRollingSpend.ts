/**
 * useRollingSpend — the last 24 hours of spend from cost_events (PAN-6098).
 *
 * Reads GET /api/costs/rolling?window=day (a server-side SUM, so a freshly
 * opened page shows existing spend). Refreshes on cost.event_recorded domain
 * events, throttled to one refetch per 5 s, and every 60 s, because some cost
 * writers emit no event and the window shrinks with time.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { refetchWhenShown } from '../lib/refetchWhenShown';
import { subscribeDashboardDomainEvents } from '../lib/store';

export const ROLLING_SPEND_QUERY_KEY = ['costs', 'rolling', 'day'] as const;
export const ROLLING_SPEND_REFETCH_MS = 60_000;
export const ROLLING_SPEND_EVENT_THROTTLE_MS = 5_000;

async function fetchRollingSpend(): Promise<number> {
  const res = await fetch('/api/costs/rolling?window=day');
  if (!res.ok) throw new Error(`GET /api/costs/rolling failed: ${res.status}`);
  const body = (await res.json()) as { totalCost?: unknown };
  if (typeof body.totalCost !== 'number' || !Number.isFinite(body.totalCost)) {
    throw new Error('GET /api/costs/rolling returned no totalCost');
  }
  return body.totalCost;
}

export function useRollingSpend(): { totalCost: number | undefined } {
  const queryClient = useQueryClient();
  const { data, isError } = useQuery({
    queryKey: ROLLING_SPEND_QUERY_KEY,
    queryFn: fetchRollingSpend,
    refetchInterval: ROLLING_SPEND_REFETCH_MS,
  });

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeDashboardDomainEvents((events) => {
      if (timer !== null) return;
      if (!events.some((event) => event.type === 'cost.event_recorded')) return;
      timer = setTimeout(() => {
        timer = null;
        refetchWhenShown(queryClient, { queryKey: ROLLING_SPEND_QUERY_KEY });
      }, ROLLING_SPEND_EVENT_THROTTLE_MS);
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [queryClient]);

  // TanStack Query keeps the previous data after a failed refetch
  // (isRefetchError); a stale amount would be a wrong amount, so an error
  // always reads as undefined.
  return { totalCost: isError ? undefined : data };
}
