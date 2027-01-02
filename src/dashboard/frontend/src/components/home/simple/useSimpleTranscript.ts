/**
 * PAN-8319: the transcript of the simple conversation, read and kept up to date as the full conversation does it:
 * live over the stream, over HTTP for a finished one, with the messages on their way at the end. The server answers
 * with the newest rows only; the page reads the earlier ones right after, so no message of the person is missing.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Conversation } from '../../CommandDeck/conversation-types';
import type { ChatMessage } from '../../chat/chat-types';
import { buildMessagesQueryFn, retryHistoryRead, type MessagesResponse } from '../../chat/messagesQuery';
import { useScheduledMessages } from '../../chat/scheduledMessages';
import { useComposerEchoes } from '../../chat/useComposerEchoes';
import { conversationMessagesQueryKey, useConversationMessagesStream } from '../../chat/useConversationMessagesStream';
import { useFirstMessage } from '../../chat/useFirstMessage';
import { useMessagesHttpFallback } from '../../chat/useMessagesHttpFallback';
import { useOlderHistory, type JumpTarget } from '../../chat/useOlderHistory';
import type { Transcript } from './conversationPhase';

/** Before every row, so a walk to it ends at the first one. */
const BEGINNING: JumpTarget = { messageId: '', key: ['', 0, 0, ''] };

export interface SimpleTranscript extends Transcript {
  /** The transcript has been read, or the browser still knows the first message. */
  loaded: boolean;
  /** The rows that the server has, without the messages on their way. */
  saved: readonly ChatMessage[];
  /** The transcript begins before the first row here. */
  hasEarlier: boolean;
  /** Those earlier rows could not be read. */
  earlierFailed: boolean;
  /** Reads back to the beginning, and gives every row that the server has; rejects when that is not possible. */
  readAll: () => Promise<readonly ChatMessage[]>;
}

export function useSimpleTranscript(conversation: Conversation): SimpleTranscript {
  const { name } = conversation;
  const queryClient = useQueryClient();
  const queryKey = conversationMessagesQueryKey(name);
  const queryFn = buildMessagesQueryFn(queryClient, queryKey, name);
  const { enabled: streams, receivedFirstPayload } = useConversationMessagesStream(conversation);
  const fallbackDue = useMessagesHttpFallback(streams, receivedFirstPayload, name);
  const { data } = useQuery({
    queryKey,
    queryFn,
    retry: retryHistoryRead,
    enabled: !streams || fallbackDue,
    refetchInterval: !streams && conversation.sessionAlive ? 2_000 : false,
  });
  const { hasOlder, error, loadOlderUntil } = useOlderHistory({
    queryKey,
    pagePath: `/api/conversations/${encodeURIComponent(name)}/messages`,
    history: data?.history,
  });
  const cursor = data?.history?.cursor;
  useEffect(() => {
    // After a failure only the person asks again.
    if (hasOlder && error === null) void loadOlderUntil(BEGINNING);
  }, [hasOlder, cursor, error, loadOlderUntil]);
  const readAll = async () => {
    await loadOlderUntil(BEGINNING);
    const rows = queryClient.getQueryData<MessagesResponse>(queryKey);
    if (rows?.history?.hasOlder) throw new Error('The earlier messages could not be read');
    return rows?.messages ?? [];
  };
  const saved = data?.messages ?? [];
  const loaded = data !== undefined && !data.discovering && (!streams || receivedFirstPayload);
  const onTheirWay = useComposerEchoes(name, saved, data?.subagents ?? [], data?.streaming ?? false, { queryClient, queryKey, queryFn });
  const first = useFirstMessage(conversation, saved, {
    hasOlder,
    readPending: !loaded,
    kept: useScheduledMessages(name, true),
  });
  return {
    messages: [...(first ? [first] : []), ...saved, ...onTheirWay],
    workLog: data?.workLog ?? [],
    loaded: loaded || first !== null,
    saved,
    hasEarlier: hasOlder,
    earlierFailed: hasOlder && error !== null,
    readAll,
  };
}
