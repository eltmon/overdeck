import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Conversation } from './ConversationList';
import { fetchWithTimeout } from '../../lib/apiFetch';

const EMPTY_CONVERSATIONS: Conversation[] = [];

/** PAN-7121: the server removed this failed handoff; reading it again cannot help. */
class RemovedHandoffError extends Error {}

/** One conversation by its id or name. Every reader of this key shares it (PAN-8319: the simple view too). */
export function conversationQuery(id: string | null | undefined) {
  return {
    queryKey: ['conversation', id],
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Conversation> => {
      const response = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(id!)}`, { signal });
      if (response.status === 410) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new RemovedHandoffError(`Handoff failed: ${body?.error ?? 'the conversation was removed.'}`);
      }
      if (!response.ok) throw new Error(response.status === 404
        ? 'Conversation not found.' : 'Could not load this conversation. Please try again.');
      return response.json();
    },
    retry: (failureCount: number, error: Error) => !(error instanceof RemovedHandoffError) && failureCount < 5,
    retryDelay: 700,
  };
}

/**
 * Deep links resolve independently of the enriched sidebar list, including archived rows.
 * `unregistered`: a pane shows this id as a session without a row, so there is nothing to look up (PAN-2649).
 */
export function usePriorityConversation(id: string | null | undefined, list = EMPTY_CONVERSATIONS, unregistered = false) {
  const listed = list.find((conversation) => String(conversation.id) === id || conversation.name === id);
  const query = useQuery({ ...conversationQuery(id), enabled: !!id && !listed && !unregistered });
  const conversations = useMemo(() => listed || !query.data ? list : [...list, query.data], [list, listed, query.data]);
  return { conversations, error: listed || unregistered ? null : query.error };
}
