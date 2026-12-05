/**
 * PAN-6057: held sessions by terminal session, read from the existing
 * ['usage-limit-hold'] query (5 s, shared with the Needs-you row through
 * React Query's cache — no new poll loop, NFR-7). The hold is the single
 * source of "this session is limited" (D-2).
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import { fetchUsageLimitHold, USAGE_LIMIT_HOLD_QUERY_KEY } from './usageLimitHold';

function useUsageLimitHoldQuery(enabled: boolean) {
  return useQuery({
    queryKey: USAGE_LIMIT_HOLD_QUERY_KEY,
    queryFn: ({ signal }) => fetchUsageLimitHold(signal),
    refetchInterval: 5000,
    retry: false,
    enabled,
  });
}

/** Held entries keyed by terminal session (agent id, conv-<name>). `enabled: false` reads only what the cache already has. */
export function useUsageLimitHoldIndex(enabled = true): ReadonlyMap<string, UsageLimitHoldEntry> {
  const { data } = useUsageLimitHoldQuery(enabled);
  return useMemo(() => new Map((data?.entries ?? []).map((entry) => [entry.session, entry])), [data]);
}

/** A conversation's hold entry by conversation name (entry id), or null. */
export function useConversationUsageLimitEntry(name: string | null | undefined, enabled = true): UsageLimitHoldEntry | null {
  const index = useUsageLimitHoldIndex(enabled && !!name);
  if (!name) return null;
  for (const entry of index.values()) if (entry.kind === 'conversation' && entry.id === name) return entry;
  return null;
}

/** The hold entry of one session, or null. */
export function useUsageLimitHoldEntry(session: string | null | undefined): UsageLimitHoldEntry | null {
  const index = useUsageLimitHoldIndex();
  return session ? index.get(session) ?? null : null;
}
