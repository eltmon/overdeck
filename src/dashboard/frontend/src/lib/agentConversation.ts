/**
 * Shared agent → synthetic Conversation projection.
 *
 * A work agent's `id` is both its tmux session name and its session-file key,
 * so a `Conversation` can be synthesized from the agent record alone — the
 * same shape `SessionPanel` synthesizes from a `SessionNode`. Extracted from
 * DrawerAgentSession (PAN-3090) so the drawer and the simple-mode narrative
 * feed stream the same transcript the same way and never drift.
 */
import type { Conversation } from '../components/CommandDeck/ConversationList';

const ENDED_AGENT_STATUSES = new Set<string>(['stopped', 'dead', 'failed']);

/**
 * The minimal agent shape a session pane needs. Both the read-model
 * AgentSnapshot (simple mode, peeks) and the REST Agent (drawer) satisfy it —
 * one conversation renderer over whichever projection the caller has.
 */
export interface SessionAgent {
  id: string;
  issueId?: string | null;
  status: string;
  role?: string | null;
  startedAt?: string | null;
  lastActivity?: string | null;
  workspace?: string | null;
  model?: string | null;
  harness?: string | null;
  runtime?: string | null;
}

export function isEndedAgent(agent: SessionAgent): boolean {
  return ENDED_AGENT_STATUSES.has(agent.status);
}

function issueAgentOrder(agent: SessionAgent): number {
  if (agent.role === 'work') return 0;
  if (agent.role === 'review') return /-review$/i.test(agent.id) ? 1 : 2;
  if (agent.role === 'test') return 3;
  if (agent.role === 'plan') return 4;
  if (agent.role === 'strike') return 5;
  return 6;
}

/** Stable lifecycle order for every issue agent, including stopped agents. */
export function sortIssueAgents<T extends SessionAgent>(agents: readonly T[]): T[] {
  return [...agents].sort((left, right) =>
    issueAgentOrder(left) - issueAgentOrder(right)
    || (left.startedAt ?? '').localeCompare(right.startedAt ?? '')
    || left.id.localeCompare(right.id));
}

/** The role that an agent's id names, for an agent with no record; null when the id is not an agent's. */
export function roleOfAgentId(id: string): string | null {
  if (id.startsWith('planning-')) return 'plan';
  if (id.startsWith('strike-')) return 'strike';
  if (!id.startsWith('agent-')) return null;
  if (/-review(?:-|$)/i.test(id)) return 'review';
  if (/-test$/i.test(id)) return 'test';
  if (/-worker-\d+$/i.test(id)) return 'worker';
  return 'work';
}

/** What an agent does, from its id alone: "Building", "Review (security)", "Planning". */
export function agentWorkWords(id: string): string {
  const slot = /-slot-(\d+)$/i.exec(id);
  if (slot) return `Building, part ${slot[1]}`;
  switch (roleOfAgentId(id)) {
    case 'plan': return 'Planning';
    case 'work': return 'Building';
    case 'test': return 'Testing';
    case 'worker': return `Worker ${/\d+$/.exec(id)![0]}`;
    case 'strike': return 'Quick fix';
    case 'review': {
      const reviewer = /-review-([a-z]+)$/i.exec(id)?.[1]?.toLowerCase();
      return reviewer && reviewer !== 'supervisor' ? `Review (${reviewer})` : 'Review';
    }
    default: return 'Agent';
  }
}

/** A short human name for an agent: "Work agent", "Worker 2", "Security reviewer". */
export function agentDisplayName(agent: SessionAgent): string {
  const slot = /^agent-[a-z]+-\d+-slot-(\d+)$/i.exec(agent.id);
  if (slot) return `Slot ${slot[1]}`;
  const worker = /-worker-(\d+)$/i.exec(agent.id);
  if (worker) return `Worker ${worker[1]}`;
  const reviewer = /-review-([a-z]+)$/i.exec(agent.id);
  if (reviewer && reviewer[1]!.toLowerCase() !== 'supervisor') {
    const role = reviewer[1]!.toLowerCase();
    return `${role[0]!.toUpperCase()}${role.slice(1)} reviewer`;
  }
  switch (agent.role) {
    case 'plan': return 'Planner';
    case 'work': return 'Work agent';
    case 'review': return 'Review';
    case 'test': return 'Test agent';
    case 'ship': return 'Ship agent';
    case 'strike': return 'Strike agent';
    default: return 'Agent';
  }
}

/** Synthesize a Conversation from an agent so ConversationPanel can render it. */
export function agentToConversation(agent: SessionAgent): Conversation {
  const ended = isEndedAgent(agent);
  return {
    id: -1,
    name: agent.id,
    tmuxSession: agent.id,
    status: ended ? 'ended' : 'active',
    cwd: agent.workspace ?? '',
    issueId: agent.issueId ?? null,
    createdAt: agent.startedAt ?? agent.lastActivity ?? '',
    // ConversationPanel reads `!sessionAlive && !endedAt` as "still spawning"
    // and shows a "Starting…" placeholder over the transcript — an ended agent
    // must report a non-null endedAt, so fall back to lastActivity/startedAt.
    endedAt: ended ? (agent.lastActivity ?? agent.startedAt ?? null) : null,
    lastAttachedAt: null,
    sessionAlive: !ended,
    sessionFile: agent.id,
    model: agent.model,
    // The agent snapshot carries the harness in `runtime` (claude-code|pi|codex);
    // fall back to runtime so the synthetic conversation is correctly tagged —
    // this drives the RPC terminal notice and pi/codex live streaming (PAN-1908).
    harness: ((agent.harness ?? agent.runtime) as Conversation['harness']) ?? null,
  };
}
