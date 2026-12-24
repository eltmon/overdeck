/**
 * useWatchedAnswers (PAN-7177) — keeps one set of server-watched answers
 * current without polling: the feeds behind "Needs you", and the small status
 * answers.
 *
 * It reads `path` when the event stream goes live (so also after every
 * reconnect), when the server names a newer revision, when the tab
 * is shown, and every 60 s in a visible tab in case an event was lost. Returns
 * the last answer while it is current, else null: then the set's readers poll.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchWithTimeout } from './apiFetch';
import { useConnectionState } from './connectionState';

export const WATCHED_SAFETY_READ_MS = 60_000;

export interface WatchedBody {
  revision: number;
  feeds: Record<string, unknown>;
  ages?: Record<string, number>;
  unanswered?: string[];
}

/** The last revision this page asked for, per set. A read for any other reason asks for new answers. */
const askedRevisions = new Map<string, number | null>();

export function useWatchedAnswers({ path, params, queryKey, revision, apply, paused = false }: {
  path: string;
  /** More of the query string, read when the request starts. */
  params?: () => Record<string, string>;
  queryKey: readonly string[];
  /** The last one that the server named; null before the first. */
  revision: number | null;
  /** Writes the answers into their readers' caches. `askedAt` is when the request began. */
  apply: (body: WatchedBody, askedAt: number) => void;
  /** Read nothing for now. The last answer stays; the end of the pause reads again. */
  paused?: boolean;
}): WatchedBody | null {
  const client = useQueryClient();
  const streamLive = useConnectionState((state) => state.streamLive);
  const { status, data } = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<WatchedBody> => {
      const query = new URLSearchParams(params?.());
      if (revision !== (askedRevisions.get(path) ?? null)) query.set('revision', String(revision));
      const askedAt = Date.now();
      const res = await fetchWithTimeout(query.size > 0 ? `${path}?${query}` : path, { signal });
      if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
      const body = await res.json() as WatchedBody | null;
      if (typeof body?.revision !== 'number' || typeof body.feeds !== 'object' || body.feeds === null) {
        throw new Error(`GET ${path}: malformed body`);
      }
      if (!signal.aborted) apply(body, askedAt);
      askedRevisions.set(path, revision);
      return body;
    },
    enabled: streamLive && !paused,
    refetchInterval: WATCHED_SAFETY_READ_MS,
    staleTime: 0,
    retry: false,
  });
  const answered = data?.revision ?? 0;
  useEffect(() => {
    // Runs after each answer too: an event during the first read cannot restart that read, whose answer may be older.
    if (!paused && revision !== null && revision > answered) void client.invalidateQueries({ queryKey, exact: true });
  }, [client, queryKey, revision, answered, paused]);
  return streamLive && status === 'success' ? data : null;
}
