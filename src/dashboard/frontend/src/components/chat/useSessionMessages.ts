/**
 * PAN-8026 — the transcript of one session for a surface beside the
 * conversation panel: the stream for harnesses that push, else a read every 2 s
 * while the session lives. It shares the panel's cache entry.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Conversation } from '../CommandDeck/ConversationList';
import { buildMessagesQueryFn, retryHistoryRead } from './messagesQuery';
import type { TranscriptSource } from './useComposerEchoes';
import { conversationMessagesQueryKey, useConversationMessagesStream } from './useConversationMessagesStream';

export function useSessionMessages(conversation: Conversation, agentId?: string) {
  const { enabled: streamEnabled } = useConversationMessagesStream(conversation);
  const queryClient = useQueryClient();
  const queryKey = conversationMessagesQueryKey(conversation.name);
  const queryFn = buildMessagesQueryFn(queryClient, queryKey, conversation.name, agentId);
  const { data, isError } = useQuery({
    queryKey,
    queryFn,
    retry: retryHistoryRead,
    enabled: !streamEnabled,
    refetchInterval: !streamEnabled && conversation.sessionAlive ? 2000 : false,
  });
  const source: TranscriptSource = { queryClient, queryKey, queryFn };
  return { data, source, failed: isError };
}
