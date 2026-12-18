/**
 * useCostStream - Real-time cost updates hook
 *
 * Polls the /api/costs/stream endpoint for new cost events. PAN-6446: one
 * stable cache entry per `limit` holds a rolling window of recent events and
 * the `since` cursor, so hook instances share one cursor and the total never
 * collapses to the latest batch.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query';

export interface CostEvent {
  ts: string;
  model: string;
  provider: string;
  cost: number;
  tokens: number;
}

interface CostStreamResponse {
  events: CostEvent[];
  byIssue: Record<string, CostEvent[]>;
  count: number;
}

async function fetchCostStream(since?: string, limit = 50): Promise<CostStreamResponse> {
  const params = new URLSearchParams();
  if (since) params.set('since', since);
  params.set('limit', limit.toString());

  const res = await fetch(`/api/costs/stream?${params}`);
  if (!res.ok) throw new Error('Failed to fetch cost stream');
  return res.json();
}

interface CostStreamWindow extends CostStreamResponse {
  cursor?: string;
}

const EMPTY_WINDOW: CostStreamWindow = { events: [], byIssue: {}, count: 0 };

function eventKey(issueId: string, e: { ts: string; provider: string; model: string; cost: number }): string {
  return `${issueId}|${e.ts}|${e.provider}|${e.model}|${e.cost}`;
}

function byTimestamp(a: CostEvent, b: CostEvent): number {
  return a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0;
}

/**
 * Exported for tests. Merges one /api/costs/stream response into the rolling
 * window. The server's `since` is inclusive and caps `events` at 50 while
 * `byIssue` carries every returned record, so the window is built from
 * `byIssue` alone: the cursor is its largest `ts`, repeats are dropped by an
 * identity key, and the global `events` list (each tagged with its
 * `issueId`) holds every record before the cursor moves past it.
 */
export function mergeCostStream(previous: CostStreamWindow, incoming: CostStreamResponse, limit: number): CostStreamWindow {
  let cursor = previous.cursor;
  const byIssue: Record<string, CostEvent[]> = { ...previous.byIssue };
  const newEvents: CostEvent[] = [];
  for (const [issueId, events] of Object.entries(incoming.byIssue)) {
    const existing = byIssue[issueId] ?? [];
    const seen = new Set(existing.map((e) => eventKey(issueId, e)));
    const added = events.filter((e) => !seen.has(eventKey(issueId, e)));
    for (const e of events) if (!cursor || e.ts > cursor) cursor = e.ts;
    if (added.length > 0) byIssue[issueId] = [...existing, ...added].slice(-limit);
    for (const e of added) newEvents.push({ ...e, issueId } as CostEvent);
  }
  if (newEvents.length === 0) return { ...previous, byIssue, cursor };
  const events = [...previous.events, ...newEvents].sort(byTimestamp).slice(-limit);
  return { events, byIssue, count: events.length, cursor };
}

export interface UseCostStreamOptions {
  enabled?: boolean;
  pollInterval?: number; // ms, default 5000 (5 seconds)
  limit?: number;
}

export interface UseCostStreamResult {
  recentEvents: CostEvent[];
  eventsByIssue: Record<string, CostEvent[]>;
  isLoading: boolean;
  error: Error | null;
  totalCost: number;
  eventCount: number;
}

/**
 * Hook to stream real-time cost events
 */
export function useCostStream(options: UseCostStreamOptions = {}): UseCostStreamResult {
  const {
    enabled = true,
    pollInterval = 5000,
    limit = 50,
  } = options;

  const queryClient = useQueryClient();
  const queryKey = ['cost-stream', limit] as const;

  const { data, isLoading, error } = useQuery({
    queryKey,
    queryFn: async () => {
      const previous = queryClient.getQueryData<CostStreamWindow>(queryKey) ?? EMPTY_WINDOW;
      const incoming = await fetchCostStream(previous.cursor, limit);
      return mergeCostStream(previous, incoming, limit);
    },
    enabled,
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
  });

  const totalCost = data?.events.reduce((sum, event) => sum + event.cost, 0) || 0;

  return {
    recentEvents: data?.events || [],
    eventsByIssue: data?.byIssue || {},
    isLoading,
    error: error as Error | null,
    totalCost,
    eventCount: data?.count || 0,
  };
}

/**
 * Hook to track cost for a specific issue in real-time
 */
export function useIssueCostStream(issueId: string, options: UseCostStreamOptions = {}) {
  const stream = useCostStream(options);

  const issueEvents = stream.eventsByIssue[issueId] || [];
  const issueCost = issueEvents.reduce((sum, event) => sum + event.cost, 0);

  return {
    ...stream,
    issueEvents,
    issueCost,
  };
}
