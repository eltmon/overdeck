/**
 * PAN-8187: which managed bot job a session works on.
 *
 * A session is bound to its job when the job starts (`startManagedBotJob`). An agent or a conversation
 * that such a session started works for the same job, however far below it is. The agent fence, the
 * launch isolation, the permission doors and the admission of new jobs ask here, so the credential a
 * child holds never decides what it may do.
 */
import { getAgentState } from '../agents/agent-state-read.js';
import { getConversationByName, getConversationByTmuxSession } from './conversations.js';
import { hasManagedBotRunners, managedBotJobOfRunner, type ManagedBotRunner } from './managed-bot-authority-records.js';

/** Who started a session, as its record names it: an agent id, a conversation name or a `conv-` session. */
export interface SessionParents {
  parentOf(runner: ManagedBotRunner): string | null;
  /** The conversation a name or a `conv-` session belongs to, by its name. */
  conversationName(ref: string): string | null;
}

const defaultParents: SessionParents = {
  parentOf: ({ kind, id }) => (kind === 'agent' ? getAgentState(id)?.parentId : getConversationByName(id)?.parentConversationName) ?? null,
  conversationName: (ref) => (getConversationByName(ref) ?? getConversationByTmuxSession(ref))?.name ?? null,
};

/** The job that binds this session, or null. A session's own job counts before one above it. */
export function managedBotJobOfSession(kind: ManagedBotRunner['kind'], id: string, parents: SessionParents = defaultParents): string | null {
  if (!hasManagedBotRunners()) return null;
  const seen = new Set<string>();
  for (let runner: ManagedBotRunner | null = { kind, id }; runner !== null && !seen.has(`${runner.kind}:${runner.id}`);) {
    seen.add(`${runner.kind}:${runner.id}`);
    const job = managedBotJobOfRunner(runner);
    if (job !== null) return job;
    const parent = parents.parentOf(runner);
    if (parent === null || parent === '') return null;
    const conversation = parents.conversationName(parent);
    runner = conversation === null ? { kind: 'agent', id: parent } : { kind: 'conversation', id: conversation };
  }
  return null;
}

/** The same for a terminal session: `conv-<name>`, or an agent id. */
export function managedBotJobOfTerminal(session: string, parents: SessionParents = defaultParents): string | null {
  if (!hasManagedBotRunners()) return null;
  const conversation = parents.conversationName(session);
  return managedBotJobOfSession(conversation === null ? 'agent' : 'conversation', conversation ?? session, parents);
}
