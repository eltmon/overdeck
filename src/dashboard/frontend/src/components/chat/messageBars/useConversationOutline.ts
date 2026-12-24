/**
 * The outline of the whole conversation, read once from the stored transcript
 * index (PAN-7161) and kept for the session (PAN-7204). A new message needs no
 * request: the loaded rows already have it.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { compareTimelineKeys, timelineKeyOfMessage, type ConversationOutline, type OutlineRow, type TimelineKey } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../../lib/apiFetch';
import type { ChatMessage } from '../chat-types';

/** Steps of one read. The server indexes at most 64 MiB of a transcript in each. */
const MAX_STEPS = 1000;

interface HeldOutline {
  transcript: string | null | undefined;
  rows: readonly OutlineRow[];
  /** Every message of the transcript up to `seen` is in `rows`. */
  complete: boolean;
  /** The newest loaded message when the read started. */
  seen: TimelineKey | null;
}

const outlinePath = (name: string, agentId: string | undefined): string => agentId
  ? `/api/agents/${encodeURIComponent(agentId)}/conversation/outline`
  : `/api/conversations/${encodeURIComponent(name)}/outline`;

/** Reads what follows the rows already held, step by step. Another transcript file starts again. */
async function readOutline(path: string, held: HeldOutline | undefined, seen: TimelineKey | null, signal: AbortSignal): Promise<HeldOutline> {
  let rows = [...(held?.rows ?? [])];
  let transcript = held?.transcript;
  for (let step = 0; step < MAX_STEPS; step++) {
    const last = rows[rows.length - 1];
    const response = await fetchWithTimeout(last ? `${path}?after=${last.position}` : path, { signal });
    if (response.status === 404) return { transcript, rows: [], complete: false, seen };
    if (!response.ok) throw new Error(`Failed to load the outline (${response.status})`);
    const answer = await response.json() as ConversationOutline;
    if (!answer.supported) return { transcript, rows: [], complete: false, seen };
    if (transcript !== undefined && answer.transcript !== transcript) {
      // The file changed while it was read: the positions held so far mean nothing in the new one.
      rows = [];
      transcript = undefined;
      continue;
    }
    transcript = answer.transcript;
    rows.push(...answer.rows);
    if (answer.complete) return { transcript, rows, complete: true, seen };
  }
  return { transcript, rows, complete: false, seen };
}

/** A message of the transcript: rows of the browser itself have no `sequence`. */
const keyOf = (message: ChatMessage | undefined): TimelineKey | null => (message ? timelineKeyOfMessage(message) : null);
const isInTranscript = (message: ChatMessage) => message.sequence !== undefined;

function newestInTranscript(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (isInTranscript(messages[i]!)) return messages[i];
  return undefined;
}

export interface Outline {
  rows: readonly OutlineRow[];
  complete: boolean;
  /** False until the first read ended, also when it failed. */
  wasRead: boolean;
  /** Reads the outline now, when nothing has read it yet. */
  load: () => Promise<readonly OutlineRow[]>;
}

const NO_ROWS: readonly OutlineRow[] = [];

export function useConversationOutline({ name, agentId, transcript, messages, hasOlder, enabled }: {
  name: string;
  agentId: string | undefined;
  transcript: string | undefined;
  messages: readonly ChatMessage[];
  hasOlder: boolean;
  enabled: boolean;
}): Outline {
  const queryClient = useQueryClient();
  const queryKey = ['conversation-outline', agentId ?? name, transcript ?? null];
  const newest = keyOf(newestInTranscript(messages));
  const { data, isSuccess, isError, isFetching, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }) => readOutline(outlinePath(name, agentId), queryClient.getQueryData<HeldOutline>(queryKey), newest, signal),
    enabled: enabled && newest !== null,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // A long disconnect replaces the loaded rows. Messages between the last read and the new rows are in neither.
  const oldest = keyOf(messages.find(isInTranscript));
  const hasGap = isSuccess && data.complete && hasOlder && oldest !== null && data.seen !== null
    && compareTimelineKeys(oldest, data.seen) > 0;
  useEffect(() => {
    if (enabled && hasGap && !isFetching) void refetch();
  }, [enabled, hasGap, isFetching, refetch]);

  return {
    rows: data?.rows ?? NO_ROWS,
    complete: data?.complete ?? false,
    wasRead: isSuccess || isError,
    load: async () => (await refetch({ cancelRefetch: false })).data?.rows ?? NO_ROWS,
  };
}
