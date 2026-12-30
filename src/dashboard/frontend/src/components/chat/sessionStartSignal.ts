/**
 * PAN-5805: a new conversation leaves "Starting…" on its own SessionStart hook,
 * not on the next conversation-list response.
 *
 * The panel reads `sessionAlive` from the `['conversations']` list query, and on
 * a busy dashboard one list response took 3-29 s. The SessionStart hook posts an
 * `agent.activity_changed` heartbeat for the conversation's session name, which
 * reaches `agentRuntimeById` over the domain-event socket in one hop. While the
 * row is still inside the spawn window, a hook event at or after the row's
 * creation means the session is up.
 *
 * The signal applies only inside the spawn window. An older row can carry hook
 * events from an earlier run, so there the list stays the authority. A runtime
 * that `agent.stopped` or `agent.heartbeat_dead` marked stopped is no signal.
 */
import { useDashboardStore } from '../../lib/store';

/**
 * How long a conversation row may show "Starting…" without a live session.
 * Genuine spawns are seconds-to-a-couple-minutes; anything older with no
 * session and no endedAt is an interrupted row (reboot/crash), not a
 * spawn-in-flight. The lifecycle poller eventually stamps endedAt — on the
 * 2026-08-05 post-reboot boot it took 5.4 minutes, and for that whole window
 * day-old conversations rendered "Starting…" while their transcripts sat on
 * disk. The spawn window keeps the placeholder for real spawns only.
 */
export const SPAWN_PLACEHOLDER_MAX_AGE_MS = 10 * 60 * 1000;

export function isWithinSpawnWindow(createdAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!createdAt) return false;
  const createdMs = Date.parse(createdAt);
  return Number.isFinite(createdMs) && nowMs - createdMs < SPAWN_PLACEHOLDER_MAX_AGE_MS;
}

/** True while a row without a session is on its way up: it waits for setup (PAN-8132), or is inside its spawn window. */
export function isStarting(
  conversation: Pick<SessionStartFields, 'createdAt' | 'setupWait' | 'startingAfterSetup'>,
  nowMs = Date.now(),
): boolean {
  return conversation.setupWait !== undefined || conversation.startingAfterSetup === true || isWithinSpawnWindow(conversation.createdAt, nowMs);
}

/** The conversation fields the spawn signals read (a structural slice of `Conversation`). */
interface SessionStartFields {
  sessionAlive: boolean;
  endedAt: string | null;
  createdAt: string;
  spawnError?: string | null;
  forkStatus?: string | null;
  setupWait?: object;
  startingAfterSetup?: boolean;
}

/** The runtime fields the signal reads (`agentRuntimeById[tmuxSession]`). */
export interface SessionRuntimeSignal {
  activity: string;
  lastActivity: string;
}

/** True when a hook event for a still-starting conversation shows its session is up. */
export function sessionStartedFromHook(conversation: SessionStartFields, runtime: SessionRuntimeSignal | undefined, nowMs = Date.now()): boolean {
  if (conversation.sessionAlive || conversation.endedAt || conversation.spawnError || conversation.forkStatus) return false;
  if (!runtime || runtime.activity === 'stopped' || !isStarting(conversation, nowMs)) return false;
  const hookMs = Date.parse(runtime.lastActivity);
  // Hook timestamps carry whole seconds (`date -Iseconds`), so compare at that precision.
  const createdSecondMs = Math.floor(Date.parse(conversation.createdAt) / 1000) * 1000;
  return Number.isFinite(hookMs) && hookMs >= createdSecondMs;
}

/** The conversation with `sessionAlive` set once its SessionStart hook has been seen. */
export function useSessionStartedConversation<T extends SessionStartFields & { tmuxSession: string }>(conversation: T): T {
  const runtime = useDashboardStore((s) => s.agentRuntimeById[conversation.tmuxSession]);
  // The React Compiler memoizes this hook, so the derived object keeps its identity between renders.
  return sessionStartedFromHook(conversation, runtime) ? { ...conversation, sessionAlive: true } : conversation;
}

/** The conversation list's poll interval while no row is about to change. */
export const CONVERSATION_LIST_POLL_MS = 10_000;

/**
 * The conversation list's poll interval. A row inside its spawn window polls at
 * 1 s, so the row leaves "Starting…" soon after the server sees its session; a
 * pending fork polls at 2 s; otherwise 10 s. Older rows with no session and no
 * `endedAt` (interrupted rows) never speed the poll up (PAN-5805). Neither does a
 * row that waits for setup: that can take days, and an event tells its end (PAN-8132).
 */
export function conversationListPollMs(rows: readonly SessionStartFields[], nowMs = Date.now()): number {
  const spawning = rows.some((c) => !c.sessionAlive && !c.endedAt && !c.spawnError && !c.forkStatus && (c.startingAfterSetup === true || isWithinSpawnWindow(c.createdAt, nowMs)));
  if (spawning) return 1000;
  const forking = rows.some((c) => c.forkStatus && c.forkStatus !== 'failed');
  return forking ? 2000 : CONVERSATION_LIST_POLL_MS;
}
