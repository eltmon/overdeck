/**
 * The kept epics and the conversations with their open questions, for the epic
 * page and for the Workspaces section (PAN-7139). This file imports nothing from
 * `components/frame`, because the section's hook imports it.
 */
import { useQuery } from '@tanstack/react-query';
import type { EpicSummary } from '@overdeck/contracts';

import { fetchConversations } from '../../lib/conversationListFetch';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import {
  useConversationPendingInputRows, usePendingAgentRequestDecisions, withPendingAgentRequests, withPendingPaneChoices,
} from '../../lib/useDecisions';
import type { Conversation } from '../CommandDeck/conversation-types';
import { fetchEpicList } from './epicApi';

const NO_EPICS: EpicSummary[] = [];

/** Empty until a read succeeds, also against a server without the route. After a restart the facts arrive one by one, so it asks sooner. */
export function useEpicList(): EpicSummary[] {
  const { data } = useQuery({
    queryKey: ['epics'],
    queryFn: fetchEpicList,
    refetchInterval: (query) => (query.state.data?.some((epic) => epic.readAt === null) ? 10_000 : 30_000),
    retry: false,
  });
  return data ?? NO_EPICS;
}

/**
 * The conversation list with the questions that reach it through two other
 * feeds: a menu or permission prompt in the terminal, and an agent's request
 * for a secret or a machine link.
 */
export function useAskingConversations(): Conversation[] {
  const { data } = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations, ...usePageStatusPolling('conversations', 10_000) });
  const { decisions } = usePendingAgentRequestDecisions();
  const inputRows = useConversationPendingInputRows();
  return withPendingPaneChoices(withPendingAgentRequests(Array.isArray(data) ? data : [], decisions), inputRows);
}
