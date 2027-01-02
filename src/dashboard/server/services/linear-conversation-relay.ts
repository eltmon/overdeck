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
 * 2. `readTurn` (`delegation-conversations.ts`) reads the turn, steps 2 to 4. One older than 30
 *    minutes gets `STILL_WORKING_RESPONSE` and stops waiting.
 * 3. A conversation that no longer exists gets `CONVERSATION_ENDED_RESPONSE`. One without a
 *    transcript yet keeps waiting.
 * 4. The turn is answered when it ended, nothing works, and the newest message id differs from the
 *    baseline. Then the last assistant message written since the send (5 s of slack for timestamp
 *    rounding) is posted as the session's `response`, cut to 10 000 characters; with none,
 *    `NO_ANSWER_RESPONSE`. A question or note to the operator alone is no answer, so the turn goes on waiting
 *    (PAN-8481). While a question or a permission request holds the conversation, its last message is that question or
 *    what came before it, so the turn goes on waiting too, also when its session ended there.
 *    When the owner approved the message and wants to see the answer first, `holdAnswer` keeps the answer in
 *    "To approve" and nothing is posted here (PAN-7892). The fixed texts are never held.
 * 5. A posted answer or a permanent failure clears the marker. A transient failure keeps it and
 *    counts the attempt; after 20 attempts the relay gives up.
 *
 * It reconciles rather than replays: the marker lives in the session map, so after a dashboard
 * restart the next tick picks up where the last one stopped. It posts before it clears, so a crash
 * between the two can post one answer twice, which beats losing it. The answer text is never
 * logged, and it is stored only when `holdAnswer` keeps it; log lines are `[linear-relay] <sessionId> <outcome>` (NFR-3).
 */
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { type ApprovalGate, approvalGate } from './approval-gate.js';
import { pendingAsksOf } from './conversation-waits.js';
import {
  ANSWER_CLOCK_SLACK_MS,
  ANSWER_POST_MAX_CHARS,
  ANSWER_TIMEOUT_MS,
  answerSince,
  defaultRecentMessages,
  NO_ANSWER_RESPONSE,
  readTurn,
  RELAY_MESSAGE_WINDOW,
  STILL_WORKING_RESPONSE,
  type RelayMessage,
} from './delegation-conversations.js';
import { CONVERSATION_ENDED_RESPONSE } from './factory-linearReply.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { createLinearAgentApi, isTransient, type LinearAgentApi } from './linear-agent-api.js';
import { gaveNoAnswer } from './linear-command-run.js';
import { readConversationActivity, type ConversationActivity } from './linear-conversation-activity.js';
import type { LinearPendingTurn, LinearSessionRecord, LinearSessionStore } from './linear-sessions.js';
import { hostOf, isHostResting } from '../../../lib/network/outbound.js';
import { LINEAR_GRAPHQL_URL } from '../../../lib/tracker/linear-client.js';

export const RELAY_TICK_MS = 10_000;
export const RELAY_MAX_ATTEMPTS = 20;

/** PAN-6601 WI-1: these moved to the provider-neutral module; re-exported so existing imports keep working. */
export { ANSWER_CLOCK_SLACK_MS, ANSWER_POST_MAX_CHARS, ANSWER_TIMEOUT_MS, answerSince, NO_ANSWER_RESPONSE, RELAY_MESSAGE_WINDOW, STILL_WORKING_RESPONSE };
export type { RelayMessage };

export interface LinearConversationRelayDeps {
  readonly sessions: Pick<LinearSessionStore, 'pendingConversationTurns' | 'setPendingTurn'>;
  readonly tokens: IntegrationTokens | null;
  readonly api?: (tokens: IntegrationTokens) => LinearAgentApi;
  readonly enabled?: () => Promise<boolean>;
  /** Keeps an answer that the owner wants to see first. False: it is posted. */
  readonly holdAnswer?: ApprovalGate['holdAnswer'];
  /** The conversation's turn state (default: its transcript). */
  readonly activity?: (name: string) => Promise<ConversationActivity>;
  /** The conversation's newest messages, oldest first. */
  readonly recentMessages?: (name: string) => Promise<readonly RelayMessage[]>;
  /** How many questions and permission requests hold the conversation's turn now. */
  readonly pendingAsks?: (name: string) => Promise<number>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface LinearConversationRelay {
  /** Runs one pass over every waiting session now. */
  reconcileNow(): Promise<void>;
  stop(): void;
}

export function startLinearConversationRelay(deps: LinearConversationRelayDeps): LinearConversationRelay {
  const enabled = deps.enabled ?? (async () => (await loadConfigNoMigration()).config.integrations.linear.delegation);
  const holdAnswer = deps.holdAnswer ?? approvalGate.holdAnswer;
  const activity = deps.activity ?? readConversationActivity;
  const recentMessages = deps.recentMessages ?? defaultRecentMessages;
  const pendingAsks = deps.pendingAsks ?? ((name: string) => pendingAsksOf(name));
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
    const reading = await readTurn(name, turn, now(), { activity, recentMessages });
    // Asked after the read above, so a question that this reading took for the answer is seen here.
    if ((reading.kind === 'answered' || reading.kind === 'no_answer') && (await pendingAsks(name)) > 0) return;
    switch (reading.kind) {
      case 'waiting':
      case 'asked':
        return;
      case 'unreadable':
        note(record.sessionId, `${reading.step}_unreadable`);
        return;
      case 'ended':
        return settle(linear, record, turn, CONVERSATION_ENDED_RESPONSE, 'ended');
      case 'timed_out':
        return settle(linear, record, turn, STILL_WORKING_RESPONSE, 'timed_out');
      case 'no_answer':
        return settle(linear, record, turn, NO_ANSWER_RESPONSE, 'no_answer');
      case 'answered':
        if (turn.entryIds !== undefined && holdAnswer(turn.entryIds, `turn:${turn.sentAt}`, reading.text)) {
          note(record.sessionId, 'answer_held');
          await deps.sessions.setPendingTurn(record.sessionId, null, now());
          return;
        }
        return settle(linear, record, turn, reading.text, 'answered');
    }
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
