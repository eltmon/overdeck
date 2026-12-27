/**
 * What a safe shutdown stopped, sorted for the resume offer (PAN-6884).
 *
 * - **Interrupted** (`isInterruptedByShutdown`): agents, mid-turn
 *   conversations and the Flywheel. They resume with the resume message.
 * - **Idle**: open conversations the drain stopped between turns. They are
 *   offered apart and resume without the message, so no turn starts.
 * - **Settled**: conversations the operator is done with. Only counted.
 */
import type { BackendRestartStoppedCounts } from '@overdeck/contracts';

import { listConversationTriage } from '../../../../lib/overdeck/conversation-triage-store.js';
import { getConversationById, getConversationByName, isAgentConversationName, type LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import { isInterruptedByShutdown, type ShutdownStoppedSession } from '../../../../lib/shutdown/drain-record.js';

export interface StoppedByShutdown {
  agents: ShutdownStoppedSession[];
  /** Conversation names the drain interrupted. */
  interrupted: string[];
  /** Names of open conversations the drain stopped between turns. */
  idle: string[];
  counts: BackendRestartStoppedCounts;
}

const conversationName = (session: ShutdownStoppedSession) => session.name ?? session.id.replace(/^conv-/, '');

export function sortStoppedSessions(
  sessions: readonly ShutdownStoppedSession[],
  settledNames: (names: readonly string[]) => ReadonlySet<string>,
): StoppedByShutdown {
  const agents = sessions.filter((session) => session.kind === 'agent');
  const conversations = sessions.filter((session) => session.kind === 'conversation');
  const interrupted = conversations.filter(isInterruptedByShutdown).map(conversationName);
  const betweenTurns = conversations.filter((session) => !isInterruptedByShutdown(session)).map(conversationName);
  const settled = settledNames(betweenTurns);
  const idle = betweenTurns.filter((name) => !settled.has(name));
  return {
    agents,
    interrupted,
    idle,
    counts: {
      total: sessions.length,
      interrupted: agents.length + interrupted.length,
      idle: idle.length,
      settled: betweenTurns.length - idle.length,
    },
  };
}

/** The row `row` is listed under in the conversation list (the rule of `displayParentIdOf`), or null. */
function listedParent(row: LegacyConversation): LegacyConversation | null {
  for (const id of [row.criticOfConversationId, row.parentConversationId]) {
    if (id === null || id === row.id) continue;
    const parent = getConversationById(id);
    if (parent && !parent.archivedAt && parent.origin !== 'vault' && !isAgentConversationName(parent.name)) return parent;
  }
  return null;
}

function displayRootName(name: string): string {
  let current = getConversationByName(name);
  if (!current) return name;
  const seen = new Set([current.id]);
  for (let parent = listedParent(current); parent; parent = listedParent(current)) {
    if (seen.has(parent.id)) return name;
    seen.add(parent.id);
    current = parent;
  }
  return current.name;
}

/**
 * The names whose conversation is settled. A settle is written on the thread's
 * display root only, so a child counts as settled with its root, as the
 * conversation list shows it. Every read of the offer calls this, so it looks
 * up the offered rows and their parents, never the whole list.
 * `exceptIdle` leaves out what only the idle sweep settled (PAN-7512): it
 * settles what nobody touched, which says nothing about interrupted work.
 */
export function settledConversationNames(names: readonly string[], options: { exceptIdle?: boolean } = {}): ReadonlySet<string> {
  const rootOf = new Map(names.map((name) => [name, displayRootName(name)]));
  const triage = listConversationTriage([...new Set(rootOf.values())]);
  return new Set(names.filter((name) => {
    const found = triage.get(rootOf.get(name)!);
    return Boolean(found?.settledAt) && !(options.exceptIdle && found?.settleReason === 'idle');
  }));
}
