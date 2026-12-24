import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { compareTimelineKeys, CONVERSATION_PAGE_DEFAULT_LIMIT, decodeTimelineCursor, type TimelineKey } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../lib/apiFetch';
import type { ChatMessage, ConversationWindow, WorkLogEntry } from './chat-types';
import { prependOlderPage, type HistoryRows } from './conversationHistory';

/** Upper bound on pages one jump may load before it gives up. */
const LOAD_OLDER_UNTIL_MAX_PAGES = 100;

interface OlderPage {
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
  window: ConversationWindow;
}

/** What a jump looks for. `key` ends the walk at its place; a compaction (`isPlace`) has no message row, so only its place can be reached. */
export type JumpTarget = { messageId: string; key?: TimelineKey; isPlace?: boolean };

async function readOlderPage(pagePath: string, before: string, size: string): Promise<OlderPage> {
  const separator = pagePath.includes('?') ? '&' : '?';
  const response = await fetchWithTimeout(`${pagePath}${separator}before=${encodeURIComponent(before)}&${size}`);
  if (!response.ok) throw new Error(`Failed to load earlier messages (${response.status})`);
  return await response.json() as OlderPage;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function reachesKey(window: ConversationWindow | undefined, key: TimelineKey): boolean {
  if (!window?.hasOlder) return true;
  const oldest = window.cursor === null ? null : decodeTimelineCursor(window.cursor);
  return oldest !== null && compareTimelineKeys(oldest, key) <= 0;
}

const holds = (rows: HistoryRows | undefined, { messageId, key, isPlace }: JumpTarget): boolean =>
  rows !== undefined && (isPlace && key ? reachesKey(rows.history, key) : rows.messages.some((message) => message.id === messageId));

/**
 * Reads large pages from `cursor` back until the target's place, and joins them
 * into one page (PAN-7204). Pages read before a failure are kept.
 */
async function readPagesUntil(
  pagePath: string,
  cursor: string,
  { messageId, key }: JumpTarget,
): Promise<{ page: OlderPage | null; error: string | null }> {
  const pages: OlderPage[] = [];
  let error: string | null = null;
  for (let before = cursor; pages.length < LOAD_OLDER_UNTIL_MAX_PAGES;) {
    try {
      pages.push(await readOlderPage(pagePath, before, 'jump=1'));
    } catch (failure) {
      error = messageOf(failure);
      break;
    }
    const { messages, window } = pages[pages.length - 1]!;
    if (messages.some((message) => message.id === messageId) || (key && reachesKey(window, key))) break;
    if (!window.hasOlder || window.cursor === null || window.cursor === before) break;
    before = window.cursor;
  }
  const oldest = pages[pages.length - 1];
  if (!oldest) return { page: null, error };
  pages.reverse();
  return {
    page: {
      messages: pages.flatMap((page) => page.messages),
      workLog: pages.flatMap((page) => page.workLog),
      window: oldest.window,
    },
    error,
  };
}

export interface OlderHistory {
  hasOlder: boolean;
  loadingOlder: boolean;
  /** At least one older page was prepended since this conversation opened. */
  loadedOlder: boolean;
  error: string | null;
  loadOlder: () => Promise<void>;
  /** Loads older rows until the target is in the cache, with one cache write; false when it is not in the transcript. */
  loadOlderUntil: (target: string | JumpTarget) => Promise<boolean>;
  /** PAN-5211: the server keeps only recent history in memory; older pages come from disk. */
  bounded: boolean;
  /** The transcript file the loaded rows come from. */
  transcript: string | undefined;
  /** The read that answers one page of messages. */
  pagePath: string | null;
}

/**
 * PAN-4558 FR-10: pages older conversation history into the message cache.
 * `pagePath` is the read that accepts `before=<cursor>&limit=<n>`; `history`
 * is the cache's current window. One request is in flight at a time.
 */
export function useOlderHistory({ queryKey, pagePath, history }: {
  queryKey: QueryKey;
  pagePath: string | null;
  history: ConversationWindow | undefined;
}): OlderHistory {
  const queryClient = useQueryClient();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadedOlder, setLoadedOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const queryKeyHash = JSON.stringify(queryKey);

  useEffect(() => {
    setLoadedOlder(false);
    setError(null);
  }, [queryKeyHash]);

  const loadOlder = useCallback((): Promise<void> => {
    if (inFlightRef.current) return inFlightRef.current;
    const cursor = queryClient.getQueryData<HistoryRows>(queryKey)?.history;
    if (!pagePath || !cursor?.hasOlder || cursor.cursor === null) return Promise.resolve();
    const requestedCursor = cursor.cursor;
    const request = (async () => {
      setLoadingOlder(true);
      try {
        const page = await readOlderPage(pagePath, requestedCursor, `limit=${CONVERSATION_PAGE_DEFAULT_LIMIT}`);
        queryClient.setQueryData<HistoryRows>(queryKey, (previous) =>
          previous ? prependOlderPage(previous, page, requestedCursor) : previous);
        setLoadedOlder(true);
        setError(null);
      } catch (err) {
        setError(messageOf(err));
      } finally {
        inFlightRef.current = null;
        setLoadingOlder(false);
      }
    })();
    inFlightRef.current = request;
    return request;
  }, [pagePath, queryClient, queryKey]);

  const loadOlderUntil = useCallback(async (wanted: string | JumpTarget): Promise<boolean> => {
    const target = typeof wanted === 'string' ? { messageId: wanted } : wanted;
    const rows = () => queryClient.getQueryData<HistoryRows>(queryKey);
    // A read is running: wait for it. Another one can start before this one continues.
    while (inFlightRef.current) await inFlightRef.current;
    if (holds(rows(), target)) return true;
    const start = rows()?.history;
    const cursor = start?.cursor ?? null;
    if (!pagePath || !start?.hasOlder || cursor === null || (target.key && reachesKey(start, target.key))) return false;
    const walk = readPagesUntil(pagePath, cursor, target).then(({ page, error: failure }) => {
      if (page) {
        queryClient.setQueryData<HistoryRows>(queryKey, (previous) => previous ? prependOlderPage(previous, page, cursor) : previous);
        setLoadedOlder(true);
      }
      setError(failure);
      inFlightRef.current = null;
      setLoadingOlder(false);
    });
    // A scroll near the top waits for the walk instead of starting a second read.
    inFlightRef.current = walk;
    setLoadingOlder(true);
    await walk;
    return holds(rows(), target);
  }, [pagePath, queryClient, queryKey]);

  return { hasOlder: history?.hasOlder ?? false, loadingOlder, loadedOlder, error, loadOlder, loadOlderUntil, bounded: history?.bounded === true, transcript: history?.transcript, pagePath };
}
