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

import { displayRootOf } from '../../../../lib/overdeck/conversation-idle-settle.js';
import { listConversationTriage } from '../../../../lib/overdeck/conversation-triage-store.js';
import { listConversations } from '../../../../lib/overdeck/conversations.js';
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

/**
 * The names whose conversation is settled. A settle is written on the thread's
 * display root only, so a child counts as settled with its root, as the
 * conversation list shows it.
 */
export function settledConversationNames(names: readonly string[]): ReadonlySet<string> {
  if (names.length === 0) return new Set();
  const rows = listConversations();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byName = new Map(rows.map((row) => [row.name, row]));
  const rootOf = new Map(names.map((name) => {
    const row = byName.get(name);
    return [name, row ? displayRootOf(row, byId).name : name];
  }));
  const triage = listConversationTriage([...new Set(rootOf.values())]);
  return new Set(names.filter((name) => Boolean(triage.get(rootOf.get(name)!)?.settledAt)));
}
