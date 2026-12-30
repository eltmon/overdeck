/** The machine's conversations as the phone reads them: one query for Home, Chats and a project's page. */
import { queryOptions } from '@tanstack/react-query';

import { fetchConversations } from '../../lib/conversationListFetch';
import type { Conversation } from '../CommandDeck/ConversationList';

export type ConversationRow = Conversation & { archivedAt?: string | null };

export async function fetchConversationList(): Promise<ConversationRow[]> {
  const rows = (await fetchConversations()) as unknown;
  return Array.isArray(rows) ? (rows as ConversationRow[]) : [];
}

export const mobileConversationsQuery = queryOptions({
  queryKey: ['mobile-conversations'],
  queryFn: fetchConversationList,
  refetchInterval: 15_000,
});
