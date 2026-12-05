/**
 * PAN-6057: held sessions, as the existing ['usage-limit-hold'] poll in
 * useDecisions (5 s, always mounted through the top bar's Needs you) publishes
 * them. Readers make no request and need no QueryClient (NFR-7). The hold is
 * the single source of "this session is limited" (D-2).
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type { UsageLimitHoldEntry, UsageLimitHoldSnapshot } from '@overdeck/contracts';

/**
 * The latest hold entries by terminal session. useDecisions' hold poll
 * publishes into it; rows, the limit card and the toasts read it.
 */
interface HeldSessionsState {
  /** False until the first hold response arrives. */
  loaded: boolean;
  bySession: ReadonlyMap<string, UsageLimitHoldEntry>;
}

const useHeldSessions = create<HeldSessionsState>(() => ({ loaded: false, bySession: new Map() }));

export function publishUsageLimitHold(snapshot: UsageLimitHoldSnapshot | undefined): void {
  // A malformed response must never throw here: useDecisions runs in the top bar on every page.
  if (!snapshot || !Array.isArray(snapshot.entries)) return;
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

/** Held entries keyed by terminal session (agent id, conv-<name>), from the published store. */
export function useUsageLimitHoldIndex(): ReadonlyMap<string, UsageLimitHoldEntry> {
  return useHeldSessions((state) => state.bySession);
}

/** A conversation's hold entry by conversation name (entry id), or null. No request: the hold poll publishes it. */
export function useConversationUsageLimitEntry(name: string | null | undefined): UsageLimitHoldEntry | null {
  const index = useUsageLimitHoldIndex();
  return useMemo(() => {
    if (!name) return null;
    for (const entry of index.values()) if (entry.kind === 'conversation' && entry.id === name) return entry;
    return null;
  }, [index, name]);
}
