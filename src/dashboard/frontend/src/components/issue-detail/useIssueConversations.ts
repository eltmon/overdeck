/**
 * PAN-6824: the conversations linked to an issue, such as the supervised
 * `pan handoff` that owns its PR. They have no agent record, so the issue
 * view's `agents` list never holds them; their issue link is on the
 * conversations list, which this hook shares with every other reader. A plain
 * chat that went on to work on the issue has no link, so the issue's cost
 * record names it (PAN-6829).
 *
 * PAN-6979: a ticket that spans several repositories also owns the
 * conversations that ran inside its member worktrees, linked or not, and the
 * linked machines' conversations that name the ticket. `ticketConversations`
 * gathers them; linked-machine rows are read-only and never matched by cwd,
 * because their cwd is a path on another machine.
 */
import { useQuery } from '@tanstack/react-query';

import type { Conversation } from '../CommandDeck/ConversationList';
import { fetchConversations } from '../../lib/conversationListFetch';
import { useIssueCostsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { useIssueMembers } from './AddMemberRepository';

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

function useConversationRows(): Conversation[] {
  const { data } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    refetchInterval: 10_000,
  });
  return Array.isArray(data) ? data : [];
}

export function useIssueConversations(issueId: string): Conversation[] {
  const rows = useConversationRows();
  const costs = useIssueCostsQuery(issueId);
  return linkedIssueConversations(rows, issueId, costs.data?.conversations);
}

/** Why a conversation belongs to the ticket: its issue link, a cwd inside a member worktree, or cost on the issue. */
export type TicketConversationMatch = 'issue' | 'member-cwd' | 'cost';

export interface TicketConversation extends Conversation {
  /** True for a linked machine's row: the page shows it but never writes to it. */
  readOnly: boolean;
  matchedBy: TicketConversationMatch;
}

function insidePath(cwd: string, path: string): boolean {
  return cwd === path || cwd.startsWith(`${path}/`);
}

/**
 * The ticket's conversations, one row each, first matching rule wins:
 * the issue link in any letter case and from any origin; then a local or vault
 * row whose cwd is a member worktree path or inside one; then a row the
 * issue's cost record names. Lanes are left out. Order: live first, then
 * issue-linked, then newest, the same stable order as `linkedIssueConversations`.
 */
export function ticketConversations(
  conversations: readonly Conversation[],
  issueId: string,
  memberPaths: readonly string[],
  costSessions: readonly string[] = [],
): TicketConversation[] {
  const wanted = issueId.toUpperCase();
  const paths = memberPaths.filter((path) => path.length > 0).map((path) => path.replace(/\/+$/, ''));
  const matchOf = (conversation: Conversation): TicketConversationMatch | null => {
    if (conversation.issueId?.toUpperCase() === wanted) return 'issue';
    if (conversation.origin !== 'linked' && paths.some((path) => insidePath(conversation.cwd, path))) return 'member-cwd';
    if (costSessions.includes(conversation.tmuxSession)) return 'cost';
    return null;
  };
  const seen = new Set<string>();
  const rows: TicketConversation[] = [];
  for (const conversation of conversations) {
    if (conversation.laneRole) continue;
    const matchedBy = matchOf(conversation);
    if (!matchedBy) continue;
    const key = `${conversation.origin ?? 'local'}:${conversation.tmuxSession}:${conversation.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ ...conversation, readOnly: conversation.origin === 'linked', matchedBy });
  }
  return rows.sort((left, right) => Number(right.sessionAlive) - Number(left.sessionAlive)
    || Number(right.matchedBy === 'issue') - Number(left.matchedBy === 'issue')
    || right.createdAt.localeCompare(left.createdAt));
}

/** The ticket's conversations for the workspace page: issue links, member-worktree cwds and cost records. */
export function useTicketConversations(issueId: string, homeWorkspacePath?: string): TicketConversation[] {
  const rows = useConversationRows();
  const costs = useIssueCostsQuery(issueId);
  const members = useIssueMembers(issueId);
  const listed = (members.data?.members ?? []).flatMap((member) => (member.path ? [member.path] : []));
  // An ordinary ticket has no membership record: its own workspace is the one checkout to match.
  const memberPaths = listed.length > 0 ? listed : homeWorkspacePath ? [homeWorkspacePath] : [];
  return ticketConversations(rows, issueId, memberPaths, costs.data?.conversations);
}
