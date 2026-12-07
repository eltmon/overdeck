/**
 * The Send-to popover's rows (PAN-6041, PRD §5.4 and D-8). Pure: the popover builds them from the
 * `['conversations']` query and `selectAgents`, both already live in the dashboard, so there is no
 * send-targets route. A note source's owner decides the scope: a conversation lists itself and its
 * issue's other conversations and agents, an issue lists its conversations and agents, a floating
 * tab lists recent conversations only.
 */
import { type AgentSnapshot, type BrowserTabOwner, laneActivityOf, type LaneActivity } from '@overdeck/contracts';

import type { Conversation } from '../components/CommandDeck/ConversationList';

/** Review scopes map to `{ kind: 'conversation' | 'issue' }`. */
export type NoteOwner = BrowserTabOwner;

export type SendTargetState = 'running' | 'idle' | 'needs you' | 'starting';

export interface SendTargetRow {
  readonly kind: 'conversation' | 'agent';
  readonly id: string;
  readonly label: string;
  readonly state: SendTargetState;
  readonly live: boolean;
}

export interface SendTargets {
  readonly scopeLabel: string;
  readonly conversations: SendTargetRow[];
  readonly agents: SendTargetRow[];
  readonly emptyConversationsText: string | null;
}

/** The pane head's text for a tab that belongs to no conversation or issue. */
export const FLOATING_SCOPE_LABEL = 'Not tied to a conversation';

const FLOATING_CONVERSATION_LIMIT = 8;

const STATE_OF: Partial<Record<LaneActivity, SendTargetState>> = {
  working: 'running',
  idle: 'idle',
  'needs-you': 'needs you',
  starting: 'starting',
};

/** Roles that never take notes: singleton runners and the knowledge agent. */
const EXCLUDED_ROLES: ReadonlySet<string> = new Set(['flywheel', 'sequencer', 'knowledge']);

const sameIssue = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && a.toLowerCase() === b.toLowerCase();

const newestFirst = (a: Conversation, b: Conversation) => Date.parse(b.createdAt) - Date.parse(a.createdAt);

function conversationRow(conversation: Conversation, now: number): SendTargetRow | null {
  const state = STATE_OF[laneActivityOf(conversation, now)];
  if (!state) return null;
  return { kind: 'conversation', id: conversation.name, label: conversation.title ?? conversation.name, state, live: state === 'running' };
}

function agentRows(issueId: string, agents: readonly AgentSnapshot[]): SendTargetRow[] {
  const kept = agents.filter(
    (agent) =>
      sameIssue(agent.issueId, issueId) &&
      (agent.status === 'running' || agent.status === 'starting') &&
      // Conversation sessions also appear in selectAgents; they are listed as conversations.
      !agent.id.startsWith('conv-') &&
      !EXCLUDED_ROLES.has(agent.role ?? 'work'),
  );
  const roleOf = (agent: AgentSnapshot) => agent.role ?? 'work';
  kept.sort((a, b) => {
    const roleA = roleOf(a);
    const roleB = roleOf(b);
    if (roleA === 'work' && roleB !== 'work') return -1;
    if (roleB === 'work' && roleA !== 'work') return 1;
    return roleA.localeCompare(roleB);
  });
  return kept.map((agent) => {
    const running = agent.status === 'running';
    return {
      kind: 'agent',
      id: agent.id,
      label: `${agent.issueId.toUpperCase()} · ${roleOf(agent)}`,
      state: running ? 'running' : 'starting',
      live: running,
    };
  });
}

function rowsOf(conversations: readonly Conversation[], now: number): SendTargetRow[] {
  return conversations.flatMap((conversation) => {
    const row = conversationRow(conversation, now);
    return row ? [row] : [];
  });
}

export function buildSendTargets(
  owner: NoteOwner,
  conversations: readonly Conversation[],
  agents: readonly AgentSnapshot[],
  now: number,
): SendTargets {
  let scopeLabel: string;
  let conversationTargets: SendTargetRow[];
  let agentTargets: SendTargetRow[] = [];

  if (owner.kind === 'conversation') {
    const self = conversations.find((conversation) => conversation.name === owner.name);
    scopeLabel = self?.title ?? self?.name ?? owner.name;
    const issueId = self?.issueId ?? null;
    const siblings = issueId
      ? conversations.filter((conversation) => conversation.name !== owner.name && sameIssue(conversation.issueId, issueId)).sort(newestFirst)
      : [];
    conversationTargets = rowsOf(self ? [self, ...siblings] : siblings, now);
    if (issueId) agentTargets = agentRows(issueId, agents);
  } else if (owner.kind === 'issue') {
    scopeLabel = owner.issueId;
    conversationTargets = rowsOf(
      conversations.filter((conversation) => sameIssue(conversation.issueId, owner.issueId)).sort(newestFirst),
      now,
    );
    agentTargets = agentRows(owner.issueId, agents);
  } else {
    scopeLabel = FLOATING_SCOPE_LABEL;
    conversationTargets = rowsOf([...conversations].sort(newestFirst), now).slice(0, FLOATING_CONVERSATION_LIMIT);
  }

  return {
    scopeLabel,
    conversations: conversationTargets,
    agents: agentTargets,
    emptyConversationsText: conversationTargets.length === 0 ? `No running conversations for ${scopeLabel}.` : null,
  };
}
