/**
 * PAN-6824: the conversations linked to an issue, such as the supervised
 * `pan handoff` that owns its PR. They have no agent record, so the issue
 * view's `agents` list never holds them; their issue link is on the
 * conversations list, which this hook shares with every other reader.
 *
 * PAN-7324: a conversation that worked on the issue is often linked to another
 * issue, to none, or archived. `GET /api/issues/:id/conversations` names each
 * one with the reason (its commits, its pull request, its cost, a review) and
 * brings the rows that the conversations list does not have.
 *
 * PAN-6979: a ticket that spans several repositories also owns the
 * conversations that ran inside its member worktrees, linked or not, and the
 * linked machines' conversations that name the ticket. `ticketConversations`
 * gathers them; linked-machine rows are read-only and never matched by cwd,
 * because their cwd is a path on another machine.
 */
import { useQuery } from '@tanstack/react-query';

import type { Conversation } from '../CommandDeck/ConversationList';
import { resolveConversationStatus } from '../CommandDeck/conversationStatus';
import type { WorkspaceRegistryRow } from '../frame/workspaceRows';
import { agentDisplayName, roleOfAgentId } from '../../lib/agentConversation';
import { fetchConversations } from '../../lib/conversationListFetch';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { issueWorkspaceRows, useWorkspaceRegistry } from '../frame/workspaceRegistry';
import { useIssueMembers, type IssueMemberRow } from './AddMemberRepository';
import { useIssueRepositories } from './useIssueRepositories';

/** Why a conversation is on the issue: `src/lib/overdeck/issue-conversations.ts`. */
export interface IssueWork {
  reasons: Array<'issue' | 'review' | 'commits' | 'pull-request' | 'cost'>;
  pullRequests: number[];
  alsoWorkedOn: string[];
}

export type IssueConversation = Conversation & {
  issueWork?: IssueWork;
  /**
   * PAN-8029: set when the only reason is that it ran in a checkout of the issue:
   * the member's key, or '' for the issue's own workspace.
   */
  checkout?: string;
};

/** Where the issue's work happens on this machine. */
export interface IssueCheckouts {
  /** The registry ids of the issue's workspaces. */
  workspaceIds: readonly string[];
  members: readonly Pick<IssueMemberRow, 'key' | 'isHome' | 'path'>[];
}

const NO_CHECKOUTS: IssueCheckouts = { workspaceIds: [], members: [] };

function insidePath(cwd: string, path: string): boolean {
  const folder = path.replace(/\/+$/, '');
  return cwd === folder || cwd.startsWith(`${folder}/`);
}

/** The checkout a conversation of this machine ran in; undefined when it ran in none of the issue's. */
function checkoutOf(conversation: Conversation, { workspaceIds, members }: IssueCheckouts): string | undefined {
  if (conversation.origin === 'linked' || conversation.laneRole) return undefined;
  // A member's checkout is inside the home's, so the longest path is the one it ran in.
  const [member] = members
    .filter((entry) => entry.path && insidePath(conversation.cwd, entry.path))
    .sort((left, right) => right.path!.length - left.path!.length);
  if (member) return member.isHome ? '' : member.key;
  return conversation.workspaceId && workspaceIds.includes(conversation.workspaceId) ? '' : undefined;
}

/** The list's rows with what the server knows about their work, then the rows only the server has. */
function withWork(conversations: readonly Conversation[], worked: readonly IssueConversation[]): IssueConversation[] {
  const byName = new Map(worked.map((row) => [row.name, row]));
  const listed = conversations.map((row): IssueConversation => {
    const work = row.origin === 'linked' ? undefined : byName.get(row.name)?.issueWork;
    return work ? { ...row, issueWork: work } : row;
  });
  const names = new Set(conversations.filter((row) => row.origin !== 'linked').map((row) => row.name));
  return [...listed, ...worked.filter((row) => !names.has(row.name))];
}

/** Whether the conversation wrote the issue's change, as its commits say. */
export function wroteIssue(conversation: IssueConversation): boolean {
  return conversation.issueWork?.reasons.includes('commits') === true;
}

/**
 * The issue's conversations: live first, then linked, then the ones that wrote it, then newest. One that
 * only ran in a checkout of the issue comes after all others that are equally live. The order
 * ignores activity on purpose: the first row is the default selection, and it must not
 * change under the reader when a conversation starts or ends a turn. Lanes are
 * left out, as on the server: their parent conversation owns the work, unless the
 * server names the lane itself.
 */
export function linkedIssueConversations(conversations: readonly Conversation[], issueId: string, worked: readonly IssueConversation[] = [], checkouts: IssueCheckouts = NO_CHECKOUTS): IssueConversation[] {
  const wanted = issueId.toUpperCase();
  const linked = (conversation: Conversation) => conversation.issueId?.toUpperCase() === wanted;
  return withWork(conversations, worked)
    .flatMap((conversation) => {
      if (conversation.issueWork || (linked(conversation) && !conversation.laneRole)) return [conversation];
      const checkout = checkoutOf(conversation, checkouts);
      return checkout === undefined ? [] : [{ ...conversation, checkout }];
    })
    .sort((left, right) => Number(right.sessionAlive) - Number(left.sessionAlive)
      || Number(left.checkout !== undefined) - Number(right.checkout !== undefined)
      || Number(linked(right)) - Number(linked(left))
      || Number(wroteIssue(right)) - Number(wroteIssue(left))
      || right.createdAt.localeCompare(left.createdAt));
}

function useConversationRows(): Conversation[] {
  const { data } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    ...usePageStatusPolling('conversations', 10_000),
  });
  return Array.isArray(data) ? data : [];
}

/** The conversations that worked on the issue, as the server found them. */
export function useWorkedConversations(issueId: string, enabled = true) {
  return useQuery({
    queryKey: ['issue-conversations', issueId],
    queryFn: async () => {
      const response = await fetch(`/api/issues/${issueId}/conversations`);
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      return ((await response.json()) as { conversations: IssueConversation[] }).conversations;
    },
    enabled,
    refetchInterval: 30_000,
  });
}

/** Whether the list is complete. Before it is, "no agent has run" would be a guess. */
export type IssueConversationsState = 'loading' | 'failed' | 'ready';

export function useIssueConversations(issueId: string): { conversations: IssueConversation[]; state: IssueConversationsState } {
  const rows = useConversationRows();
  const worked = useWorkedConversations(issueId);
  const { members } = useIssueRepositories(issueId);
  const workspaceIds = issueWorkspaceRows(useWorkspaceRegistry(), issueId).map((row) => row.id);
  return {
    conversations: linkedIssueConversations(rows, issueId, worked.data, { workspaceIds, members }),
    state: worked.data ? 'ready' : worked.isError ? 'failed' : 'loading',
  };
}

/** The title, or for the row of a finished agent what the agent was: "Work agent", "Review". */
export function issueConversationName({ name, title }: Pick<Conversation, 'name' | 'title'>): string {
  if (title) return title;
  const role = roleOfAgentId(name);
  return role ? agentDisplayName({ id: name, role, status: 'stopped' }) : name;
}

const MORE_AFTER = 3;

/** What the conversation did for the issue, in one line. Empty when only the issue link is known. */
export function issueWorkText({ reasons, pullRequests, alsoWorkedOn }: IssueWork): string {
  const numbers = pullRequests.map((number) => `#${number}`).join(', ');
  const work = reasons.includes('commits') ? (numbers ? `Wrote ${numbers}` : 'Wrote commits')
    : reasons.includes('review') ? (numbers ? `Reviewed ${numbers}` : 'Reviewer')
      : reasons.includes('pull-request') ? `Linked to ${numbers}`
        : reasons.includes('cost') && !reasons.includes('issue') ? 'Has cost on this issue' : '';
  const others = alsoWorkedOn.slice(0, MORE_AFTER).join(', ');
  const more = alsoWorkedOn.length - MORE_AFTER;
  return [work, others && `also worked on ${others}${more > 0 ? ` and ${more} more` : ''}`].filter(Boolean).join(' · ');
}

/** Why a conversation belongs to the ticket: its issue link, a cwd inside a member worktree, or its work on the issue. */
export type TicketConversationMatch = 'issue' | 'member-cwd' | 'work';

export interface TicketConversation extends IssueConversation {
  /** True for a linked machine's row: the page shows it but never writes to it. */
  readOnly: boolean;
  matchedBy: TicketConversationMatch;
}

/**
 * The ticket's conversations, one row each, first matching rule wins:
 * the issue link in any letter case and from any origin; then a local or vault
 * row whose cwd is a member worktree path or inside one; then a row the
 * server names for its work on the issue. Lanes are left out. Order: live first, then
 * issue-linked, then newest, the same stable order as `linkedIssueConversations`.
 */
export function ticketConversations(
  conversations: readonly Conversation[],
  issueId: string,
  memberPaths: readonly string[],
  worked: readonly IssueConversation[] = [],
): TicketConversation[] {
  const wanted = issueId.toUpperCase();
  const paths = memberPaths.filter((path) => path.length > 0).map((path) => path.replace(/\/+$/, ''));
  const matchOf = (conversation: IssueConversation): TicketConversationMatch | null => {
    if (conversation.issueId?.toUpperCase() === wanted) return 'issue';
    if (conversation.origin !== 'linked' && paths.some((path) => insidePath(conversation.cwd, path))) return 'member-cwd';
    if (conversation.issueWork) return 'work';
    return null;
  };
  const seen = new Set<string>();
  const rows: TicketConversation[] = [];
  for (const conversation of withWork(conversations, worked)) {
    if (conversation.laneRole && !conversation.issueWork) continue;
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

/** The ticket's conversations for the workspace page: issue links, member-worktree cwds and work on the issue. */
export function useTicketConversations(issueId: string, homeWorkspacePath?: string): TicketConversation[] {
  const rows = useConversationRows();
  const worked = useWorkedConversations(issueId);
  const members = useIssueMembers(issueId);
  const listed = (members.data?.members ?? []).flatMap((member) => (member.path ? [member.path] : []));
  // An ordinary ticket has no membership record: its own workspace is the one checkout to match.
  const memberPaths = listed.length > 0 ? listed : homeWorkspacePath ? [homeWorkspacePath] : [];
  return ticketConversations(rows, issueId, memberPaths, worked.data);
}

/** A conversation as the epic page lists it (PAN-7139). */
export interface EpicConversation extends Conversation {
  /** True for a linked machine's row. */
  readOnly: boolean;
  /** The ticket it comes with; null: it belongs to the epic itself. */
  ticket: string | null;
  /** What it waits for the operator with; null when it waits for nothing. */
  asks: string | null;
}

function askOf(conversation: Conversation): string | null {
  if (conversation.origin === 'linked') return null;
  const status = resolveConversationStatus({ ...conversation, isAwaitingPermission: false, isCompacting: false, usageLimited: false, offlineLinked: false });
  if (status.kind !== 'needs-you') return null;
  return conversation.pendingAskUserQuestion ? 'Has a question' : status.label;
}

/**
 * The conversations of an epic, one row each, first matching rule wins: linked
 * to the epic; linked to one of its tickets; on this machine and in a workspace
 * of the epic or of a ticket. It asks the server for nothing per ticket, so a
 * ticket's own page can list more, such as one that only wrote its commits.
 * The caller folds the pending-input feeds into `conversations`. Lanes are left
 * out. Order: with a question first, then live, then newest.
 */
export function epicConversations(
  conversations: readonly Conversation[],
  epicKey: string,
  ticketKeys: readonly string[],
  registry: readonly Pick<WorkspaceRegistryRow, 'id' | 'issueId'>[],
): EpicConversation[] {
  const keys = new Map([...ticketKeys, epicKey].map((key) => [key.toUpperCase(), key]));
  const workspaces = new Map(registry.map((row) => [row.id, row.issueId?.toUpperCase()]));
  const keyOf = (conversation: Conversation) => {
    const linked = keys.get(conversation.issueId?.toUpperCase() ?? '');
    if (linked || conversation.origin === 'linked' || !conversation.workspaceId) return linked;
    return keys.get(workspaces.get(conversation.workspaceId) ?? '');
  };
  const rows = new Map<string, EpicConversation>();
  for (const conversation of conversations) {
    const key = conversation.laneRole ? undefined : keyOf(conversation);
    const id = `${conversation.origin ?? 'local'}:${conversation.tmuxSession}:${conversation.id}`;
    if (!key || rows.has(id)) continue;
    rows.set(id, { ...conversation, readOnly: conversation.origin === 'linked', ticket: key === epicKey ? null : key, asks: askOf(conversation) });
  }
  return [...rows.values()].sort((left, right) => Number(right.asks !== null) - Number(left.asks !== null)
    || Number(right.sessionAlive) - Number(left.sessionAlive)
    || right.createdAt.localeCompare(left.createdAt));
}
