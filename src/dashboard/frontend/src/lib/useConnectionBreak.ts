/**
 * PAN-7651: the sessions whose connection to Claude broke, as
 * `useConnectionBreakFeed` publishes them: the top bar on the desktop, and the
 * pages of the phone that list conversations or what needs you. Rows make no request and
 * need no QueryClient, like those of `useUsageLimitHoldEntry.ts`.
 */
import { useEffect } from 'react';
import type { ConnectionBreakEntry, ConnectionBreakSnapshot } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { create } from 'zustand';

import { fetchWithTimeout } from './apiFetch';
import { useNeedsYouPolling } from './needsYouPush';

export const CONNECTION_BREAKS_QUERY_KEY = ['connection-breaks'] as const;

/** Asked only while the page does not get the feeds of Needs you pushed. Throws, so a failed read keeps the last answer. */
export async function fetchConnectionBreaks(signal?: AbortSignal): Promise<ConnectionBreakSnapshot> {
  const res = await fetchWithTimeout('/api/connection-breaks', { signal });
  if (!res.ok) throw new Error(`GET /api/connection-breaks failed: ${res.status}`);
  return res.json() as Promise<ConnectionBreakSnapshot>;
}

type BreaksBySession = ReadonlyMap<string, ConnectionBreakEntry>;

const useBreaks = create<{ bySession: BreaksBySession }>(() => ({ bySession: new Map() }));

export function publishConnectionBreaks(snapshot: ConnectionBreakSnapshot | undefined): void {
  // A malformed answer must not throw: the feed is read on every page.
  if (!snapshot || !Array.isArray(snapshot.entries)) return;
  useBreaks.setState({ bySession: new Map(snapshot.entries.map((entry) => [entry.session, entry])) });
}

/** Reads the feed, one request for all callers, and publishes it for the rows. */
export function useConnectionBreakFeed(): ConnectionBreakSnapshot | undefined {
  const { data } = useQuery({
    queryKey: CONNECTION_BREAKS_QUERY_KEY,
    queryFn: ({ signal }) => fetchConnectionBreaks(signal),
    ...useNeedsYouPolling(),
    retry: false,
  });
  useEffect(() => publishConnectionBreaks(data), [data]);
  return data;
}

/** The session to look a conversation up by; null for one of another machine, whose session can have the name of one here. */
export function localSession(conv: { origin?: string | null; tmuxSession: string } | null | undefined): string | null {
  return !conv || conv.origin === 'linked' || conv.origin === 'vault' ? null : conv.tmuxSession;
}

/** The broken connections by terminal session (agent id, conv-<name>). */
export function useConnectionBreaks(): BreaksBySession {
  return useBreaks((state) => state.bySession);
}

/** One session's broken connection, or null. */
export function useConnectionBreak(session: string | null | undefined): ConnectionBreakEntry | null {
  return useBreaks((state) => (session ? state.bySession.get(session) ?? null : null));
}
