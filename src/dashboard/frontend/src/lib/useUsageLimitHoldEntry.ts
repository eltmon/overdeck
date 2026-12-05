/**
 * PAN-6057: held sessions by terminal session, read from the existing
 * ['usage-limit-hold'] query (5 s, shared with the Needs-you row through
 * React Query's cache — no new poll loop, NFR-7). The hold is the single
 * source of "this session is limited" (D-2).
 */
import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { create } from 'zustand';
import type { UsageLimitHoldEntry, UsageLimitHoldSnapshot } from '@overdeck/contracts';
import { fetchUsageLimitHold, USAGE_LIMIT_HOLD_QUERY_KEY } from './usageLimitHold';

/**
 * The latest hold entries by terminal session, for list rows: they read this
 * store (no QueryClient, no request per row). Whatever polls the hold — the
 * Needs-you decisions (useDecisions) or a conversation's limit card —
 * publishes into it.
 */
interface HeldSessionsState {
  /** False until the first hold response arrives. */
  loaded: boolean;
  bySession: ReadonlyMap<string, UsageLimitHoldEntry>;
}

const useHeldSessions = create<HeldSessionsState>(() => ({ loaded: false, bySession: new Map() }));

export function publishUsageLimitHold(snapshot: UsageLimitHoldSnapshot | undefined): void {
  if (!snapshot) return;
  useHeldSessions.setState({ loaded: true, bySession: new Map(snapshot.entries.map((entry) => [entry.session, entry])) });
}

/** The current held entries, and a subscription to every later publish (WI-17 toasts). */
export function readHeldSessions(): HeldSessionsState {
  return useHeldSessions.getState();
}

/** Test seam: back to "no response yet". */
export function _resetHeldSessionsForTests(): void {
  useHeldSessions.setState({ loaded: false, bySession: new Map() });
}

export function subscribeHeldSessions(listener: (state: HeldSessionsState) => void): () => void {
  return useHeldSessions.subscribe(listener);
}

/** A row's hold entry by terminal session, or null. */
export function useHeldSession(session: string | null | undefined): UsageLimitHoldEntry | null {
  return useHeldSessions((state) => (session ? state.bySession.get(session) ?? null : null));
}

function useUsageLimitHoldQuery(enabled: boolean) {
  const query = useQuery({
    queryKey: USAGE_LIMIT_HOLD_QUERY_KEY,
    queryFn: ({ signal }) => fetchUsageLimitHold(signal),
    refetchInterval: 5000,
    retry: false,
    enabled,
  });
  useEffect(() => publishUsageLimitHold(query.data), [query.data]);
  return query;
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
