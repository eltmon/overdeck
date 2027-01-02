/**
 * The relay of a chat provider's threads (PAN-6601 WI-7, shared since PAN-7718 WI-1).
 *
 * Every 10 seconds it first runs `asks.pass`, where the provider has one: it sends the questions and
 * permission requests of the threads' work to the people who started it (PAN-6602). Then it reads the
 * live thread records (`chat-threads.ts`) and posts what a thread waits for, one record at a time:
 *
 * 1. `starting` that this process does not work on was cut off by a restart. The thread is told, and
 *    nothing is started again.
 * 2. A `conversation.turn` that has ended gets the conversation's answer, or a fixed text when there
 *    is none (`readTurn`). While the conversation waits for a person, its last message is its question,
 *    so nothing is posted and the time does not count toward the 30 minutes (PAN-6602 FR-7). A question that
 *    was asked without stopping holds back no answer, and a turn with nothing else waits (PAN-8481). Without
 *    `asks` nobody can tell, and it never counts as waiting.
 * 3. An `issue` run gets one post when its pull request opens, one when no agent came up after
 *    planning, and one when the issue is merged or closed, which ends the run. The facts are the
 *    dashboard's own derived state; nothing here asks GitHub. A merged or closed state that is the
 *    first one seen in a run belongs to an earlier run and is ignored.
 *
 * It reconciles rather than replays: after a restart the next pass goes on where the last one
 * stopped. A post comes before its record write, so a crash between the two can repeat one post,
 * which is better than losing it. Each post has a `what` that is the same when it is repeated, so a
 * provider that can drop the second one does. A record that somebody else changed is left alone until
 * the next pass. A post that the provider refuses is over. One that failed in a transient way waits; an
 * answer is given up after 20 such failures. A provider that is not reached at all counts as no failure
 * and ends the pass, so an unreachable one gets one try per pass.
 *
 * What a rule of a managed bot answers in a thread goes through `chat-rooms.ts`, with the same `post` (PAN-8192).
 *
 * A pass does nothing with the opt-in off or while the provider is `resting`. Answers pass
 * `safeAnswer` and are never logged. One is stored only when the owner wants to see it first: `holdAnswer`
 * then keeps it in "To approve" (PAN-7881), and the fixed texts are never held. Log lines are `[<log tag>] <thread key> <outcome>`.
 */
import type { DerivedIssueState } from '@overdeck/contracts';

import { withNetworkLane } from '../../../lib/network/network-call.js';
import type { ChatTexts } from './chat-request.js';
import type { ChatConversationTurn, ChatThreadRecord, ChatThreadStore } from './chat-threads.js';
import { ANSWER_CLOCK_SLACK_MS, defaultRecentMessages, NO_ANSWER_RESPONSE, readTurn, STILL_WORKING_RESPONSE, type RelayMessage } from './delegation-conversations.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { readConversationActivity, type ConversationActivity } from './linear-conversation-activity.js';

export const CHAT_RELAY_TICK_MS = 10_000;
export const CHAT_RELAY_MAX_ATTEMPTS = 20;
/** After an ask closed, the transcript may need this long to show the answer and the work that follows. */
export const CHAT_ASK_SETTLE_MS = 15_000;
/** How far ahead the end of a wait is written; one write per minute while a conversation waits. */
const WAIT_LEASE_MS = 60_000;

/** The provider was not reached: the rest of the pass waits for the next tick. */
export class ChatNotReached extends Error {}

/**
 * Does a conversation wait for a person? `pending`: it does now. `open`: its last ask is not closed yet.
 * `unread`: nobody can tell. `asked`: a question is open that does not stop the conversation (PAN-8481).
 */
export type ChatAskWait = 'pending' | 'open' | 'unread' | 'asked' | 'clear';

/** The questions and permission requests of the threads' work (PAN-6602). */
export interface ChatRelayAsks<R extends ChatThreadRecord> {
  /** Throws `ChatNotReached` when the rest must wait for the next tick. */
  pass(records: readonly R[]): Promise<void>;
  waitOf(conversation: string): Promise<ChatAskWait>;
  lastClosedAt(conversation: string): Promise<number | null>;
}

/** `what` names the post within its record, and `markdown` is an answer that `safeAnswer` has cleaned. */
export type ChatRelayPost = { readonly what: string } & ({ readonly text: string } | { readonly markdown: string });

export interface ChatThreadRelayOptions<R extends ChatThreadRecord> {
  readonly store: Pick<ChatThreadStore<R>, 'pending' | 'get' | 'update'>;
  /** Opens every log line: `slack-relay`. */
  readonly logTag: string;
  readonly texts: ChatTexts;
  post(record: R, post: ChatRelayPost): Promise<void>;
  /** The provider, or overdeck.ai on the way to it, gave no answer: no failure is counted. */
  notReached(error: unknown): boolean;
  /** A failed post that a later try may not meet. */
  isTransient(error: unknown): boolean;
  /** The answer without secrets and without anything that notifies people. */
  safeAnswer(text: string): string;
  /**
   * Keeps an answer for the owner, who approved the messages `entryIds` and wants to see it first (PAN-7881). `answer`
   * is the same when the same answer is offered again. False: it is posted.
   */
  holdAnswer(entryIds: readonly string[], answer: string, text: string): boolean;
  /** The provider is known not to be reachable now, so the pass is skipped. */
  resting(): boolean;
  /** The opt-in. */
  enabled(): Promise<boolean>;
  /** The handler of this process works on a start in the thread (`chat-delegation.ts`). */
  isStarting(key: string): boolean;
  /** Absent: nothing ever waits for a person. */
  readonly asks?: ChatRelayAsks<R>;
  readonly derivedState?: (issueId: string) => DerivedIssueState | null;
  /** The conversation's turn state (default: its transcript). */
  readonly activity?: (name: string) => Promise<ConversationActivity>;
  /** The conversation's newest messages, oldest first. */
  readonly recentMessages?: (name: string) => Promise<readonly RelayMessage[]>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ChatThreadRelay {
  /** Runs one pass over every live record now. */
  reconcileNow(): Promise<void>;
  stop(): void;
}

type Sent = 'posted' | 'transient' | 'refused';

/** Somebody changed the record since it was read: the next pass sees the new one. */
class RecordChanged extends Error {}

export function startChatThreadRelay<R extends ChatThreadRecord>(options: ChatThreadRelayOptions<R>): ChatThreadRelay {
  const {
    store,
    logTag,
    texts,
    asks,
    derivedState = (issueId) => getSharedIssueService().getDerivedState(issueId),
    activity = readConversationActivity,
    recentMessages = defaultRecentMessages,
    now = Date.now,
    log = (line) => console.log(line),
  } = options;

  let queue: Promise<void> = Promise.resolve();
  let running = false;
  let stopped = false;

  /** One record during one pass. */
  class Thread {
    constructor(private record: R) {}

    note(outcome: string): void {
      log(`[${logTag}] ${this.record.key.slice(this.record.key.indexOf('|') + 1)} ${outcome}`);
    }

    /** Posts only while the record is still the one that was read. */
    private async send(post: ChatRelayPost): Promise<Sent> {
      const { record } = this;
      if (stopped || (await store.get(record.key)) !== record) throw new RecordChanged();
      try {
        await options.post(record, post);
        return 'posted';
      } catch (error) {
        if (options.notReached(error)) throw new ChatNotReached();
        const sent = options.isTransient(error) ? 'transient' : 'refused';
        this.note(`post_${sent}`);
        return sent;
      }
    }

    private async save(change: Partial<ChatThreadRecord>): Promise<void> {
      const { record } = this;
      let saved = false;
      const next = await store.update(
        record.key,
        (current) => {
          if (current !== record) return null;
          saved = true;
          return { ...record, ...change };
        },
        now(),
      );
      if (!saved || next === null) throw new RecordChanged();
      this.record = next;
    }

    async reconcile(): Promise<void> {
      await this.reportInterruption();
      await this.relayAnswer();
      await this.reportIssue();
    }

    private async reportInterruption(): Promise<void> {
      const { starting, key } = this.record;
      if (starting === null || options.isStarting(key)) return;
      if ((await this.send({ what: `interrupted:${starting.id}`, text: texts.interrupted })) === 'transient') return;
      this.note('interrupted');
      await this.save({ starting: null });
    }

    private async relayAnswer(): Promise<void> {
      const { conversation } = this.record;
      const turn = conversation?.turn ?? null;
      if (conversation === null || turn === null) return;
      const closedAt = (await asks?.lastClosedAt(conversation.name)) ?? null;
      let lastMessageId: string | null = null;
      const reading = await readTurn(conversation.name, { ...turn, timeoutFrom: Math.max(closedAt ?? 0, turn.waitedUntil ?? 0) }, now(), {
        activity: async (name) => {
          const state = await activity(name);
          if (state.kind === 'read') lastMessageId = state.lastMessageId;
          return state;
        },
        recentMessages,
      });
      if (reading.kind === 'unreadable') return this.note(`${reading.step}_unreadable`);
      if (reading.kind !== 'ended') {
        // Asked after the read above, so a question that this reading took for the answer is seen here.
        const wait = (await asks?.waitOf(conversation.name)) ?? 'clear';
        if (wait === 'pending') return this.hold(conversation, turn, reading.kind === 'waiting' ? null : lastMessageId);
        // The answer goes out while such a question is open. A turn that has none yet waits, as long as it takes.
        if (wait === 'asked' && reading.kind !== 'answered') {
          return this.hold(conversation, turn, reading.kind === 'waiting' || reading.kind === 'timed_out' ? null : lastMessageId);
        }
        if (reading.kind === 'waiting' || wait === 'open') return;
        if (wait === 'unread' && reading.kind !== 'timed_out') return this.note('wait_unreadable');
        if (closedAt !== null && now() - closedAt < CHAT_ASK_SETTLE_MS) return;
      }
      const fixed = { ended: texts.ended, timed_out: STILL_WORKING_RESPONSE, no_answer: NO_ANSWER_RESPONSE, asked: NO_ANSWER_RESPONSE };
      const what = `turn:${turn.sentAt}`;
      if (reading.kind === 'answered' && turn.entryIds !== undefined && options.holdAnswer(turn.entryIds, what, options.safeAnswer(reading.text))) {
        this.note('answer_held');
        return this.save({ conversation: { ...conversation, turn: null } });
      }
      const sent = await this.send(reading.kind === 'answered' ? { what, markdown: options.safeAnswer(reading.text) } : { what, text: fixed[reading.kind] });
      if (sent === 'transient' && turn.attempts + 1 < CHAT_RELAY_MAX_ATTEMPTS) {
        return this.save({ conversation: { ...conversation, turn: { ...turn, attempts: turn.attempts + 1 } } });
      }
      this.note(sent === 'posted' ? reading.kind : 'gave_up');
      // An ended conversation leaves the record, so the next mention opens a new one.
      await this.save({ conversation: reading.kind === 'ended' ? null : { ...conversation, turn: null } });
    }

    /**
     * The conversation waits for a person now. The time is kept on the turn, because the close of an ask is
     * the end of the wait only when the ask was sent. It is kept a minute ahead, which saves most writes.
     * `questionId` is the last message of a turn that has ended: the answer is a message after it, so the
     * turn starts again there. `readTurn` allows for clock slack, which must not reach back to it.
     */
    private async hold(conversation: NonNullable<ChatThreadRecord['conversation']>, turn: ChatConversationTurn, questionId: string | null): Promise<void> {
      if (questionId === null && (turn.waitedUntil ?? 0) > now()) return;
      const restart = questionId === null ? {} : { sentAt: now() + ANSWER_CLOCK_SLACK_MS, baselineMessageId: questionId };
      await this.save({ conversation: { ...conversation, turn: { ...turn, ...restart, waitedUntil: now() + WAIT_LEASE_MS } } });
    }

    private async reportIssue(): Promise<void> {
      const { issue } = this.record;
      if (issue === null) return;
      const { issueId, runId, lastState } = issue;
      const derived = derivedState(issueId);
      if (derived === null) return;
      const merged = derived.state === 'merged' || (derived.state === 'closed' && derived.pr?.merged === true);
      const finished = merged || derived.state === 'closed';
      if (finished && lastState === null) return;

      if (finished) {
        const text = merged ? texts.merged(issueId, derived.pr?.url ?? null) : texts.issueClosed(issueId);
        const sent = await this.send({ what: `end:${runId}`, text });
        if (sent === 'transient') return;
        if (sent === 'posted') this.note(merged ? 'merged' : 'closed');
        return this.save({ issue: null });
      }
      const { pr } = derived;
      if (pr && pr.merged !== true && !(await this.postOnce(`pr:${pr.number}`, `pr:${runId}:${pr.number}`, texts.pr(issueId, pr.url)))) return;
      if (derived.attention === 'work-not-started' && !(await this.postOnce('failed', `failed:${runId}`, texts.notStarted(issueId)))) return;
      if (this.record.issue !== null && this.record.issue.lastState !== derived.state) {
        await this.save({ issue: { ...this.record.issue, lastState: derived.state } });
      }
    }

    /** One post per run and key. False when the run is over or the post must wait. */
    private async postOnce(key: string, what: string, text: string): Promise<boolean> {
      const { issue } = this.record;
      if (issue === null) return false;
      if (issue.postedKeys.includes(key)) return true;
      const sent = await this.send({ what, text });
      if (sent === 'transient') return false;
      if (sent === 'refused') {
        await this.save({ issue: null });
        return false;
      }
      this.note(key.startsWith('pr:') ? 'pull_request' : 'not_started');
      await this.save({ issue: { ...issue, postedKeys: [...issue.postedKeys, key] } });
      return true;
    }
  }

  async function pass(): Promise<void> {
    if (stopped || options.resting() || !(await options.enabled())) return;
    const records = await store.pending();
    try {
      await asks?.pass(records);
    } catch (error) {
      if (error instanceof ChatNotReached) return;
      log(`[${logTag}] - asks_failed`);
    }
    for (const record of records) {
      if (stopped) return;
      const thread = new Thread(record);
      try {
        await thread.reconcile();
      } catch (error) {
        if (error instanceof ChatNotReached) return;
        if (!(error instanceof RecordChanged)) thread.note('relay_failed');
      }
    }
  }

  function reconcileNow(): Promise<void> {
    const run = queue.then(() => withNetworkLane('pulse', pass)).catch(() => log(`[${logTag}] - reconcile failed`));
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
  }, CHAT_RELAY_TICK_MS);
  timer.unref?.();

  return {
    reconcileNow,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
