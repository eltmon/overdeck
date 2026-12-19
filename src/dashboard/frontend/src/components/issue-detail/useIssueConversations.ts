/**
 * PAN-6824: the conversations linked to an issue, such as the supervised
 * `pan handoff` that owns its PR. They have no agent record, so the issue
 * view's `agents` list never holds them; their issue link is on the
 * conversations list, which this hook shares with every other reader. A plain
 * chat that went on to work on the issue has no link, so the issue's cost
 * record names it (PAN-6829).
 */
import { useQuery } from '@tanstack/react-query';

import { fetchConversations, type Conversation } from '../CommandDeck/ConversationList';
import { useIssueCostsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';

/**
 * The issue's conversations: live first, then linked, then newest. The order ignores
 * activity on purpose: the first row is the default selection, and it must not
 * change under the reader when a conversation starts or ends a turn. Lanes are
 * left out, as on the server (`listIssueConversations`): their parent
 * conversation owns the work.
 */
export function linkedIssueConversations(conversations: readonly Conversation[], issueId: string, costSessions: readonly string[] = []): Conversation[] {
  const wanted = issueId.toUpperCase();
  const linked = (conversation: Conversation) => conversation.issueId?.toUpperCase() === wanted;
  return conversations
    .filter((conversation) => (linked(conversation) || costSessions.includes(conversation.tmuxSession)) && !conversation.laneRole)
    .sort((left, right) => Number(right.sessionAlive) - Number(left.sessionAlive)
      || Number(linked(right)) - Number(linked(left))
      || right.createdAt.localeCompare(left.createdAt));
}

export function useIssueConversations(issueId: string): Conversation[] {
  const { data } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    refetchInterval: 10_000,
  });
  const costs = useIssueCostsQuery(issueId);
  return linkedIssueConversations(Array.isArray(data) ? data : [], issueId, costs.data?.conversations);
}
