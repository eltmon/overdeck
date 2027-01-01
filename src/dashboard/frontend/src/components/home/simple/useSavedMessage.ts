/**
 * The message that Home holds from Send until it has gone out (PAN-8316).
 *
 * Its conversation opens when it waits no more. An answer from before the Send can arrive after it,
 * so a fresh read has to agree first. The name is kept for this tab, so a reload in between opens the
 * conversation too, and does not show an empty box.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConversationStartWait, WaitingStart, WaitingStartState } from '@overdeck/contracts';
import { fetchWaitingStart, useWaitingStart, WAITING_START_QUERY_KEY } from '../../../lib/waitingStart';

const STORAGE_KEY = 'overdeck:waiting-start';
const RETRY_MS = 2_000;

function storedName(): string | null {
  try { return sessionStorage.getItem(STORAGE_KEY); } catch { return null; }
}
function storeName(name: string | null): void {
  try {
    if (name === null) sessionStorage.removeItem(STORAGE_KEY);
    else sessionStorage.setItem(STORAGE_KEY, name);
  } catch { /* Only a reload in the last moment then shows the box. */ }
}

export interface SentMessage {
  name: string;
  text: string;
  startWait?: ConversationStartWait | null;
}

export interface SavedMessage {
  /** What to show. Undefined: a message waits or just went out, and the server has not answered yet. Null: none. */
  waiting: WaitingStart | null | undefined;
  /** Send was answered. */
  sent: (message: SentMessage) => void;
  /** Opens the conversation of the message, if there is one. */
  open: () => void;
}

const openConversation = (name: string) => {
  storeName(null);
  window.location.assign(`/conv/${encodeURIComponent(name)}`);
};

export function useSavedMessage(): SavedMessage {
  const queryClient = useQueryClient();
  const { data, dataUpdatedAt } = useWaitingStart();
  const [mine, setMine] = useState<{ name: string; waiting?: WaitingStart } | null>(() => {
    const name = storedName();
    return name === null ? null : { name };
  });
  const now = data?.waiting ?? null;
  if (now && now !== mine?.waiting && (mine === null || mine.name === now.name)) setMine({ name: now.name, waiting: now });
  const name = mine?.name ?? null;

  useEffect(() => {
    if (name !== null) storeName(name);
  }, [name]);

  const gone = data !== undefined && name !== null && now?.name !== name;
  const { data: fresh } = useQuery({
    queryKey: ['waiting-start-gone', name, dataUpdatedAt],
    queryFn: fetchWaitingStart,
    enabled: gone,
    staleTime: Infinity,
    gcTime: 0,
    retry: true,
    retryDelay: RETRY_MS,
  });
  useEffect(() => {
    if (!gone || !fresh) return;
    if (fresh.waiting?.name === name) queryClient.setQueryData(WAITING_START_QUERY_KEY, fresh);
    else openConversation(name);
  }, [gone, fresh, name, queryClient]);

  useEffect(() => {
    // Back from the conversation can bring this page as it was.
    const shown = ({ persisted }: PageTransitionEvent) => { if (persisted) setMine(null); };
    window.addEventListener('pageshow', shown);
    return () => window.removeEventListener('pageshow', shown);
  }, []);

  return {
    waiting: mine ? mine.waiting : null,
    sent: ({ name: sentName, text, startWait }) => {
      if (!startWait) return openConversation(sentName);
      const waiting: WaitingStart = { name: sentName, text, wait: startWait, account: null, canChangeAccount: true };
      storeName(sentName);
      setMine({ name: sentName, waiting });
      void queryClient.cancelQueries({ queryKey: WAITING_START_QUERY_KEY }).then(() => {
        queryClient.setQueryData(WAITING_START_QUERY_KEY, { waiting } satisfies WaitingStartState);
        void queryClient.invalidateQueries({ queryKey: WAITING_START_QUERY_KEY });
      });
    },
    open: () => { if (name !== null) openConversation(name); },
  };
}
