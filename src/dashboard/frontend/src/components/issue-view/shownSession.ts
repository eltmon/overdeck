/** PAN-8026 — the session that the Conversation tab shows. The message box writes to it, "Latest" and "Short" tell its story. */
import { agentDisplayName, agentToConversation, type SessionAgent } from '../../lib/agentConversation';
import type { Conversation } from '../CommandDeck/ConversationList';
import { issueConversationName, type IssueConversation } from '../issue-detail/useIssueConversations';

export interface ShownSession {
  name: string;
  conversation: Conversation;
  /** Set for an agent of the issue: its messages go through the agent routes. */
  agentId?: string;
}

export function shownSession(agents: readonly SessionAgent[], conversations: readonly IssueConversation[], id: string | null): ShownSession | null {
  const agent = agents.find((candidate) => candidate.id === id);
  if (agent) return { name: agentDisplayName(agent), conversation: agentToConversation(agent), agentId: agent.id };
  const conversation = conversations.find((candidate) => candidate.name === id);
  return conversation ? { name: issueConversationName(conversation), conversation } : null;
}
