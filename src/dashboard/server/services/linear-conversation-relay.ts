/**
 * The Linear conversation relay (PAN-6149 D-13, FR-2, FR-5).
 *
 * A mention that no running agent can take opens a project conversation (`factory-linearReply.ts`),
 * and its Linear session waits for that conversation's answer: the session record is `conversation`
 * with a `pendingTurn` marker (when the message was sent, the conversation's last message id before
 * it, and how many posts failed). Every 10 seconds this relay reads the waiting sessions from the
 * session map and, one at a time on a serial queue, checks each conversation's transcript:
 *
 * 1. With the opt-in off or no token client, it does nothing.
 * 2. A turn older than 30 minutes gets `STILL_WORKING_RESPONSE` and stops waiting.
 * 3. A conversation that no longer exists gets `CONVERSATION_ENDED_RESPONSE`. One without a
 *    transcript yet keeps waiting.
 * 4. The turn is answered when it ended, nothing works, and the newest message id differs from the
 *    baseline. Then the last assistant message written since the send (5 s of slack for timestamp
 *    rounding) is posted as the session's `response`, cut to 10 000 characters; with none,
 *    `NO_ANSWER_RESPONSE`.
 * 5. A posted answer or a permanent failure clears the marker. A transient failure keeps it and
 *    counts the attempt; after 20 attempts the relay gives up.
 *
 * It reconciles rather than replays: the marker lives in the session map, so after a dashboard
 * restart the next tick picks up where the last one stopped. It posts before it clears, so a crash
 * between the two can post one answer twice, which beats losing it. The answer text is posted, never
 * stored or logged; log lines are `[linear-relay] <sessionId> <outcome>` (NFR-3).
 */
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { CONVERSATION_ENDED_RESPONSE } from './factory-linearReply.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { createLinearAgentApi, type LinearAgentApi } from './linear-agent-api.js';
import { gaveNoAnswer, isTransient } from './linear-command-run.js';
import { readConversationActivity, type ConversationActivity } from './linear-conversation-activity.js';
import type { LinearPendingTurn, LinearSessionRecord, LinearSessionStore } from './linear-sessions.js';
import { hostOf, isHostResting } from '../../../lib/network/outbound.js';
import { LINEAR_GRAPHQL_URL } from '../../../lib/tracker/linear-client.js';

export const RELAY_TICK_MS = 10_000;
export const ANSWER_TIMEOUT_MS = 30 * 60_000;
export const ANSWER_POST_MAX_CHARS = 10_000;
export const RELAY_MAX_ATTEMPTS = 20;
/** An answer written up to this long before the send still counts (timestamp rounding). */
export const ANSWER_CLOCK_SLACK_MS = 5_000;
/** How many of the newest conversation messages the relay reads. */
export const RELAY_MESSAGE_WINDOW = 20;

export const STILL_WORKING_RESPONSE =
  'The conversation is still working after 30 minutes. Its answer will be in the Overdeck dashboard on this machine.';
export const NO_ANSWER_RESPONSE = 'The conversation finished without a written answer. Open it in the Overdeck dashboard on this machine.';
const CUT_NOTE = '\n\nThe full answer is in the Overdeck dashboard on this machine.';

/** One conversation message as the relay reads it. */
export interface RelayMessage {
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface LinearConversationRelayDeps {
  readonly sessions: Pick<LinearSessionStore, 'pendingConversationTurns' | 'setPendingTurn'>;
  readonly tokens: IntegrationTokens | null;
  readonly api?: (tokens: IntegrationTokens) => LinearAgentApi;
  readonly enabled?: () => Promise<boolean>;
  /** The conversation's turn state (default: its transcript). */
  readonly activity?: (name: string) => Promise<ConversationActivity>;
  /** The conversation's newest messages, oldest first. */
  readonly recentMessages?: (name: string) => Promise<readonly RelayMessage[]>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface LinearConversationRelay {
  /** Runs one pass over every waiting session now. */
  reconcileNow(): Promise<void>;
  stop(): void;
}

/** The default message reader: the newest messages of the conversation's transcript. */
async function defaultRecentMessages(name: string): Promise<readonly RelayMessage[]> {
  // Loaded on first use: a static import would tie this relay (and anywhere-boot.ts) to the route modules.
  const [{ getConversationMessagesRead }, { conversationReadDependencies }] = await Promise.all([
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../routes/conversations.js'),
  ]);
  const read = await getConversationMessagesRead(name, conversationReadDependencies, undefined, { mode: 'latest', limit: RELAY_MESSAGE_WINDOW });
  if (read.status !== undefined && read.status >= 300) throw new Error('conversation messages unavailable');
  const messages = (read.body as { readonly messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return [];
  return messages.flatMap((message: unknown): RelayMessage[] => {
    const row = message as { readonly role?: unknown; readonly text?: unknown; readonly createdAt?: unknown } | null;
    return typeof row?.role === 'string' && typeof row.text === 'string' && typeof row.createdAt === 'string'
      ? [{ role: row.role, text: row.text, createdAt: row.createdAt }]
      : [];
  });
}

/** D-13 step 5: the last assistant answer written since the send, cut to the post limit; null when none. */
export function answerSince(messages: readonly RelayMessage[], sentAt: number): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== 'assistant' || message.text.trim() === '') continue;
    const at = Date.parse(message.createdAt);
    if (Number.isNaN(at) || at < sentAt - ANSWER_CLOCK_SLACK_MS) continue;
    const text = message.text.trim();
    return text.length <= ANSWER_POST_MAX_CHARS ? text : `${text.slice(0, ANSWER_POST_MAX_CHARS)}…${CUT_NOTE}`;
  }
  return null;
}

export function startLinearConversationRelay(deps: LinearConversationRelayDeps): LinearConversationRelay {
  const enabled = deps.enabled ?? (async () => (await loadConfigNoMigration()).config.integrations.linear.delegation);
  const activity = deps.activity ?? readConversationActivity;
  const recentMessages = deps.recentMessages ?? defaultRecentMessages;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  const api = deps.tokens === null ? null : (deps.api ?? ((tokens) => createLinearAgentApi({ tokens })))(deps.tokens);

  let queue: Promise<void> = Promise.resolve();
  let running = false;
  let stopped = false;

  const note = (sessionId: string, outcome: string): void => log(`[linear-relay] ${sessionId} ${outcome}`);

  /** Posts `body` as the session's response, then clears or counts the pending turn (step 6). */
  async function settle(linear: LinearAgentApi, record: LinearSessionRecord, turn: LinearPendingTurn, body: string, outcome: string): Promise<void> {
    try {
      await linear.postActivity(record.installationId, record.sessionId, { type: 'response', body });
    } catch (error) {
      // PAN-7396: Linear gave no answer, so this was no attempt; the turn waits for the next pass.
      if (gaveNoAnswer(error)) return;
      if (!isTransient(error)) {
        note(record.sessionId, 'post_permanent');
        await deps.sessions.setPendingTurn(record.sessionId, null, now());
        return;
      }
      const attempts = turn.attempts + 1;
      if (attempts >= RELAY_MAX_ATTEMPTS) {
        note(record.sessionId, 'gave_up');
        await deps.sessions.setPendingTurn(record.sessionId, null, now());
        return;
      }
      note(record.sessionId, 'post_transient');
      await deps.sessions.setPendingTurn(record.sessionId, { ...turn, attempts }, now());
      return;
    }
    note(record.sessionId, outcome);
    await deps.sessions.setPendingTurn(record.sessionId, null, now());
  }

  async function relayOne(linear: LinearAgentApi, record: LinearSessionRecord): Promise<void> {
    const turn = record.pendingTurn;
    const name = record.conversationName;
    if (turn === undefined) return;
    if (name === undefined) {
      await settle(linear, record, turn, CONVERSATION_ENDED_RESPONSE, 'ended');
      return;
    }
    if (now() - turn.sentAt > ANSWER_TIMEOUT_MS) {
      await settle(linear, record, turn, STILL_WORKING_RESPONSE, 'timed_out');
      return;
    }
    let state: ConversationActivity;
    try {
      state = await activity(name);
    } catch {
      note(record.sessionId, 'activity_unreadable');
      return;
    }
    if (state.kind === 'missing') {
      await settle(linear, record, turn, CONVERSATION_ENDED_RESPONSE, 'ended');
      return;
    }
    if (state.kind === 'no-transcript') return;
    const ready = state.turnEnded && !state.isWorking && state.lastMessageId !== null && state.lastMessageId !== turn.baselineMessageId;
    if (!ready) return;
    let messages: readonly RelayMessage[];
    try {
      messages = await recentMessages(name);
    } catch {
      note(record.sessionId, 'messages_unreadable');
      return;
    }
    const answer = answerSince(messages, turn.sentAt);
    await settle(linear, record, turn, answer ?? NO_ANSWER_RESPONSE, answer === null ? 'no_answer' : 'answered');
  }

  async function pass(): Promise<void> {
    if (stopped || api === null || isHostResting(hostOf(LINEAR_GRAPHQL_URL)) || !(await enabled())) return;
    const waiting = await deps.sessions.pendingConversationTurns();
    for (const record of waiting) {
      if (stopped) return;
      try {
        await relayOne(api, record);
      } catch {
        note(record.sessionId, 'relay_failed');
      }
    }
  }

  function reconcileNow(): Promise<void> {
    const run = queue.then(pass).catch(() => {
      log('[linear-relay] - reconcile failed');
    });
    queue = run;
    return run;
  }

  const timer = setInterval(() => {
    // A slow pass is never stacked behind itself: the next tick after it finishes runs again.
    if (running || stopped) return;
    running = true;
    void reconcileNow().finally(() => {
      running = false;
    });
  }, RELAY_TICK_MS);
  timer.unref?.();

  return {
    reconcileNow,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
