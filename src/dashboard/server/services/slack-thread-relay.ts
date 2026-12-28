/**
 * The Slack thread relay (PAN-6601 WI-7, FR-2, FR-5, NFR-3).
 *
 * Every 10 seconds it first runs `asks.pass`, which sends the questions and permission requests of the
 * threads' work to the people who started it (`slack-ask-watch.ts`, PAN-6602). Then it reads the live
 * thread records (`slack-threads.ts`) and posts what a thread waits for, one record at a time:
 *
 * 1. `starting` that this process does not work on was cut off by a restart. The thread is told, and
 *    nothing is started again.
 * 2. A `conversation.turn` that has ended gets the conversation's answer, or a fixed text when there
 *    is none (`readTurn`). While the conversation waits for a person, its last message is its question,
 *    so nothing is posted and the time does not count toward the 30 minutes (PAN-6602 FR-7).
 * 3. An `issue` run gets one post when its pull request opens, one when no agent came up after
 *    planning, and one when the issue is merged or closed, which ends the run. The facts are the
 *    dashboard's own derived state; nothing here asks GitHub (D-14). A merged or closed state that is
 *    the first one seen in a run belongs to an earlier run and is ignored.
 *
 * It reconciles rather than replays: after a restart the next pass goes on where the last one
 * stopped. A post comes before its record write, so a crash between the two can repeat one post,
 * which is better than losing it (D-13). A record that somebody else changed is left alone until the
 * next pass. A post that Slack refuses is over. One that failed in a transient way waits; an answer
 * is given up after 20 such failures. Slack not being reached at all counts as no failure and ends
 * the pass, so an unreachable Slack gets one try per pass.
 *
 * A pass does nothing with the opt-in off or while slack.com is resting. Answers pass `safeAnswer`
 * and are never stored or logged; log lines are `[slack-relay] <thread key> <outcome>` (NFR-4).
 */
import type { DerivedIssueState } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { isHostResting } from '../../../lib/network/outbound.js';
import { ANSWER_CLOCK_SLACK_MS, defaultRecentMessages, NO_ANSWER_RESPONSE, readTurn, STILL_WORKING_RESPONSE, type RelayMessage } from './delegation-conversations.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { gaveNoAnswer } from './linear-command-run.js';
import { readConversationActivity, type ConversationActivity } from './linear-conversation-activity.js';
import { SlackNotReached, type SlackAskWatch } from './slack-ask-watch.js';
import { safeAnswer, SLACK_TEXT } from './slack-request.js';
import type { SlackConversationTurn, SlackThreadRecord, SlackThreadStore } from './slack-threads.js';
import { isSlackTransient, SLACK_HOST, type SlackWebApi } from './slack-web-api.js';

export const SLACK_RELAY_TICK_MS = 10_000;
export const SLACK_RELAY_MAX_ATTEMPTS = 20;
/** After an ask closed, the transcript may need this long to show the answer and the work that follows. */
export const SLACK_ASK_SETTLE_MS = 15_000;
/** How far ahead the end of a wait is written; one write per minute while a conversation waits. */
export const SLACK_WAIT_LEASE_MS = 60_000;

export interface SlackThreadRelayDeps {
  readonly store: Pick<SlackThreadStore, 'pending' | 'get' | 'update'>;
  readonly api: Pick<SlackWebApi, 'post'>;
  /** The handler of this process works on a start in the thread (`factory-slack.ts`). */
  readonly isStarting: (key: string) => boolean;
  /** The questions and permission requests of the threads' work (PAN-6602). */
  readonly asks: Pick<SlackAskWatch, 'pass' | 'waitOf' | 'lastClosedAt'>;
  readonly enabled?: () => Promise<boolean>;
  readonly derivedState?: (issueId: string) => DerivedIssueState | null;
  /** The conversation's turn state (default: its transcript). */
  readonly activity?: (name: string) => Promise<ConversationActivity>;
  /** The conversation's newest messages, oldest first. */
  readonly recentMessages?: (name: string) => Promise<readonly RelayMessage[]>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface SlackThreadRelay {
  /** Runs one pass over every live record now. */
  reconcileNow(): Promise<void>;
  stop(): void;
}

type Sent = 'posted' | 'transient' | 'refused';

/** Somebody changed the record since it was read: the next pass sees the new one. */
class RecordChanged extends Error {}

export function startSlackThreadRelay(deps: SlackThreadRelayDeps): SlackThreadRelay {
  const {
    store,
    api,
    isStarting,
    asks,
    enabled = async () => (await loadConfigNoMigration()).config.integrations.slack.delegation,
    derivedState = (issueId) => getSharedIssueService().getDerivedState(issueId),
    activity = readConversationActivity,
    recentMessages = defaultRecentMessages,
    now = Date.now,
    log = (line) => console.log(line),
  } = deps;

  let queue: Promise<void> = Promise.resolve();
  let running = false;
  let stopped = false;

  /** One record during one pass. */
  class Thread {
    constructor(private record: SlackThreadRecord) {}

    note(outcome: string): void {
      log(`[slack-relay] ${this.record.key.slice(this.record.key.indexOf('|') + 1)} ${outcome}`);
    }

    /** Posts only while the record is still the one that was read. */
    private async send(body: { readonly text: string } | { readonly markdown: string }): Promise<Sent> {
      const { record } = this;
      if (stopped || (await store.get(record.key)) !== record) throw new RecordChanged();
      try {
        await api.post(record.installationId, { channel: record.channel, threadTs: record.threadTs, ...body });
        return 'posted';
      } catch (error) {
        if (gaveNoAnswer(error)) throw new SlackNotReached();
        const sent = isSlackTransient(error) ? 'transient' : 'refused';
        this.note(`post_${sent}`);
        return sent;
      }
    }

    private async save(change: Partial<SlackThreadRecord>): Promise<void> {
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
      if (this.record.starting === null || isStarting(this.record.key)) return;
      if ((await this.send({ text: SLACK_TEXT.interrupted })) === 'transient') return;
      this.note('interrupted');
      await this.save({ starting: null });
    }

    private async relayAnswer(): Promise<void> {
      const { conversation } = this.record;
      const turn = conversation?.turn ?? null;
      if (conversation === null || turn === null) return;
      const closedAt = await asks.lastClosedAt(conversation.name);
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
        const wait = await asks.waitOf(conversation.name);
        if (wait === 'pending') return this.hold(conversation, turn, reading.kind === 'waiting' ? null : lastMessageId);
        if (reading.kind === 'waiting' || wait === 'open') return;
        if (wait === 'unread' && reading.kind !== 'timed_out') return this.note('wait_unreadable');
        if (closedAt !== null && now() - closedAt < SLACK_ASK_SETTLE_MS) return;
      }
      const texts = { ended: SLACK_TEXT.ended, timed_out: STILL_WORKING_RESPONSE, no_answer: NO_ANSWER_RESPONSE };
      const sent = await this.send(reading.kind === 'answered' ? { markdown: safeAnswer(reading.text) } : { text: texts[reading.kind] });
      if (sent === 'transient' && turn.attempts + 1 < SLACK_RELAY_MAX_ATTEMPTS) {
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
    private async hold(conversation: NonNullable<SlackThreadRecord['conversation']>, turn: SlackConversationTurn, questionId: string | null): Promise<void> {
      if (questionId === null && (turn.waitedUntil ?? 0) > now()) return;
      const restart = questionId === null ? {} : { sentAt: now() + ANSWER_CLOCK_SLACK_MS, baselineMessageId: questionId };
      await this.save({ conversation: { ...conversation, turn: { ...turn, ...restart, waitedUntil: now() + SLACK_WAIT_LEASE_MS } } });
    }

    private async reportIssue(): Promise<void> {
      const { issue } = this.record;
      if (issue === null) return;
      const { issueId, lastState } = issue;
      const derived = derivedState(issueId);
      if (derived === null) return;
      const merged = derived.state === 'merged' || (derived.state === 'closed' && derived.pr?.merged === true);
      const finished = merged || derived.state === 'closed';
      if (finished && lastState === null) return;

      if (finished) {
        const text = merged ? SLACK_TEXT.merged(issueId, derived.pr?.url ?? null) : SLACK_TEXT.issueClosed(issueId);
        const sent = await this.send({ text });
        if (sent === 'transient') return;
        if (sent === 'posted') this.note(merged ? 'merged' : 'closed');
        return this.save({ issue: null });
      }
      const { pr } = derived;
      if (pr && pr.merged !== true && !(await this.postOnce(`pr:${pr.number}`, SLACK_TEXT.pr(issueId, pr.url)))) return;
      if (derived.attention === 'work-not-started' && !(await this.postOnce('failed', SLACK_TEXT.notStarted(issueId)))) return;
      if (this.record.issue !== null && this.record.issue.lastState !== derived.state) {
        await this.save({ issue: { ...this.record.issue, lastState: derived.state } });
      }
    }

    /** One post per run and key. False when the run is over or the post must wait. */
    private async postOnce(key: string, text: string): Promise<boolean> {
      const { issue } = this.record;
      if (issue === null) return false;
      if (issue.postedKeys.includes(key)) return true;
      const sent = await this.send({ text });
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
    if (stopped || isHostResting(SLACK_HOST) || !(await enabled())) return;
    const records = await store.pending();
    try {
      await asks.pass(records);
    } catch (error) {
      if (error instanceof SlackNotReached) return;
      log('[slack-relay] - asks_failed');
    }
    for (const record of records) {
      if (stopped) return;
      const thread = new Thread(record);
      try {
        await thread.reconcile();
      } catch (error) {
        if (error instanceof SlackNotReached) return;
        if (!(error instanceof RecordChanged)) thread.note('relay_failed');
      }
    }
  }

  function reconcileNow(): Promise<void> {
    const run = queue.then(() => withNetworkLane('pulse', pass)).catch(() => log('[slack-relay] - reconcile failed'));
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
  }, SLACK_RELAY_TICK_MS);
  timer.unref?.();

  return {
    reconcileNow,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
