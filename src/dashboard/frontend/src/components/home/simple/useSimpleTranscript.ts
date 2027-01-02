/**
 * PAN-8319: the transcript of the simple conversation, read and kept up to date as the full conversation does it:
 * live over the stream, over HTTP for a finished one, with the messages on their way at the end.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Conversation } from '../../CommandDeck/conversation-types';
import type { ChatMessage } from '../../chat/chat-types';
import { buildMessagesQueryFn, retryHistoryRead } from '../../chat/messagesQuery';
import { useScheduledMessages } from '../../chat/scheduledMessages';
import { useComposerEchoes } from '../../chat/useComposerEchoes';
import { conversationMessagesQueryKey, useConversationMessagesStream } from '../../chat/useConversationMessagesStream';
import { useFirstMessage } from '../../chat/useFirstMessage';
import { useMessagesHttpFallback } from '../../chat/useMessagesHttpFallback';
import type { Transcript } from './conversationPhase';

export interface SimpleTranscript extends Transcript {
  /** The transcript has been read, or the browser still knows the first message. */
  loaded: boolean;
  /** The rows that the server has, without the messages on their way. */
  saved: readonly ChatMessage[];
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
  const saved = data?.messages ?? [];
  const loaded = data !== undefined && !data.discovering && (!streams || receivedFirstPayload);
  const onTheirWay = useComposerEchoes(name, saved, data?.subagents ?? [], data?.streaming ?? false, { queryClient, queryKey, queryFn });
  const first = useFirstMessage(conversation, saved, {
    hasOlder: data?.history?.hasOlder ?? false,
    readPending: !loaded,
    kept: useScheduledMessages(name, true),
  });
  return {
    messages: [...(first ? [first] : []), ...saved, ...onTheirWay],
    workLog: data?.workLog ?? [],
    loaded: loaded || first !== null,
    saved,
  };
}
