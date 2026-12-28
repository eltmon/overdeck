/**
 * The questions and permission requests of Slack-started work (PAN-6602 WI-4, FR-1 to FR-3, FR-6).
 *
 * The thread relay calls `pass` before it looks at the threads. One pass:
 *
 * 1. opens an ask again that is `answering` while this process does not work on it: a restart cut it off;
 * 2. reads every subject once: those of the asks that are not closed, and those of the live threads whose
 *    starter is known. An ask that two reads in a row did not find is closed as answered elsewhere
 *    (D-8); a failed read counts as nothing. What waits and has no ask gets one, in the state `sending`;
 * 3. sends the asks in `sending`, posts the thread lines, and makes the last changes of closed messages.
 *
 * The person who started the subject gets the direct message, once overdeck.ai says that they are still
 * allowed. A person who is not, or whose message Slack refuses, gets nothing, and the thread says that
 * Overdeck needs an answer. Only the first ask of a thread and subject posts a line there (D-5), and
 * never in a direct message, where the person already is (D-4).
 *
 * A question and a channel request have ids of their own, so one ask is made for each, ever. A prompt has
 * only its text, and the same command can be asked again: a closed ask counts for it only while the
 * read may be older than the answer, or while the prompt that could not be sent is still on screen.
 *
 * A record is written before the message (D-7), so a crash between the two repeats one message. Failures
 * that may pass are tried 20 times; Slack not being reached is no failure and ends the pass. Log lines are
 * `[slack-ask] <ask id> <outcome>`.
 */
import type { IntegrationInstalls } from './integration-installs.js';
import { gaveNoAnswer } from './linear-command-run.js';
import type { PendingAsk, SlackAskSources } from './slack-ask-sources.js';
import type { SlackAskRecord, SlackAskStore, SlackAskSubject } from './slack-ask-store.js';
import { isSlackPersonAllowed, type SlackAsks } from './slack-asks.js';
import { askMessage, SLACK_TEXT } from './slack-request.js';
import type { SlackThreadRecord } from './slack-threads.js';
import { isSlackTransient, type SlackWebApi } from './slack-web-api.js';

export const SLACK_ASK_MAX_ATTEMPTS = 20;

/** Slack was not reached: the rest of the pass waits for the next tick. */
export class SlackNotReached extends Error {}

/**
 * Does a conversation wait for a person? `pending`: it does now. `open`: its last ask is not closed yet.
 * `unread`: nobody can tell.
 */
export type SlackAskWait = 'pending' | 'open' | 'unread' | 'clear';

export interface SlackAskWatchDeps {
  readonly store: Pick<SlackAskStore, 'all' | 'update'>;
  readonly asks: Pick<SlackAsks, 'isWorking' | 'close' | 'finishEdit' | 'shown'>;
  readonly api: Pick<SlackWebApi, 'openDirect' | 'postDirect' | 'post'>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly sources: Pick<SlackAskSources, 'read'>;
  now(): number;
  newId(): string;
  log(line: string): void;
}

/** A subject that Slack started: who gets its asks, and the thread that gets the line. */
interface Start {
  readonly subject: SlackAskSubject;
  readonly person: string;
  readonly at: number;
  readonly record: SlackThreadRecord;
}

function keyOf({ kind, name }: SlackAskSubject): string {
  return `${kind}:${name}`;
}

/** D-3: the subjects with a known starter; of two threads that started one agent, the newest start. */
function startsOf(records: readonly SlackThreadRecord[]): Map<string, Start> {
  const starts = new Map<string, Start>();
  const add = (start: Start): void => {
    const key = keyOf(start.subject);
    if ((starts.get(key)?.at ?? -Infinity) < start.at) starts.set(key, start);
  };
  for (const record of records) {
    const { issue, conversation } = record;
    if (issue?.startedBy) {
      const { issueId, startedBy } = issue;
      for (const role of ['agent', 'planning']) {
        add({ subject: { kind: 'agent', name: `${role}-${issueId.toLowerCase()}`, issueId }, person: startedBy.user, at: startedBy.at, record });
      }
    }
    if (conversation?.startedBy) {
      add({ subject: { kind: 'conversation', name: conversation.name, issueId: null }, person: conversation.startedBy, at: record.createdAt, record });
    }
  }
  return starts;
}

function openQuestions(asks: readonly SlackAskRecord[]): string[] {
  return asks.filter((ask) => ask.state !== 'closed' && ask.kind === 'question').map((ask) => ask.ref);
}

export class SlackAskWatch {
  /** How many reads in a row did not find an ask. */
  private readonly misses = new Map<string, number>();
  /** The failed sends and thread lines of an ask. */
  private readonly attempts = new Map<string, number>();
  /** The refs that the last read of a subject found. */
  private lastRefs = new Map<string, ReadonlySet<string>>();

  constructor(private readonly deps: SlackAskWatchDeps) {}

  /** Throws `SlackNotReached` when the rest must wait for the next tick. */
  async pass(records: readonly SlackThreadRecord[]): Promise<void> {
    const waiting = await this.readSubjects(startsOf(records));
    for (const ask of await this.deps.store.all()) {
      if (ask.state !== 'sending') continue;
      const pending = waiting.get(keyOf(ask.subject))?.find(({ kind, ref }) => kind === ask.kind && ref === ask.ref);
      if (pending !== undefined) await this.send(ask, pending);
    }
    for (const ask of await this.deps.store.all()) {
      if (ask.line !== null) await this.postLine(ask, ask.line);
      if (ask.edit !== null && !this.deps.asks.isWorking(ask.id)) await this.retryEdit(ask, ask.edit);
    }
  }

  async waitOf(conversation: string): Promise<SlackAskWait> {
    const asks = await this.asksOf(conversation);
    let pending: readonly PendingAsk[] | null;
    try {
      pending = await this.deps.sources.read({ kind: 'conversation', name: conversation, issueId: null }, openQuestions(asks));
    } catch {
      pending = null;
    }
    if (pending !== null && pending.length > 0) return 'pending';
    if (asks.some((ask) => ask.state !== 'closed')) return 'open';
    return pending === null ? 'unread' : 'clear';
  }

  async lastClosedAt(conversation: string): Promise<number | null> {
    const times = (await this.asksOf(conversation)).flatMap(({ closedAt }) => (closedAt === null ? [] : [closedAt]));
    return times.length === 0 ? null : Math.max(...times);
  }

  private async asksOf(conversation: string): Promise<SlackAskRecord[]> {
    return (await this.deps.store.all()).filter(({ subject }) => subject.kind === 'conversation' && subject.name === conversation);
  }

  // ---- steps 1 and 2: nothing here calls Slack ----

  private async readSubjects(starts: ReadonlyMap<string, Start>): Promise<Map<string, readonly PendingAsk[]>> {
    const { deps } = this;
    const subjects = new Map<string, SlackAskSubject>();
    for (const ask of await deps.store.all()) {
      if (ask.state === 'closed') continue;
      if (ask.state === 'answering') {
        await deps.store.update(ask.id, (current) => (current?.state === 'answering' && !deps.asks.isWorking(ask.id) ? { ...current, state: 'open' } : null), deps.now());
      }
      subjects.set(keyOf(ask.subject), ask.subject);
    }
    for (const [key, { subject }] of starts) subjects.set(key, subject);

    const waiting = new Map<string, readonly PendingAsk[]>();
    const refs = new Map<string, ReadonlySet<string>>();
    for (const [key, subject] of subjects) {
      const readAt = deps.now();
      const asks = (await deps.store.all()).filter((ask) => keyOf(ask.subject) === key);
      let pending: readonly PendingAsk[];
      try {
        pending = await deps.sources.read(subject, openQuestions(asks));
      } catch {
        const before = this.lastRefs.get(key);
        if (before) refs.set(key, before);
        continue;
      }
      waiting.set(key, pending);
      refs.set(key, new Set(pending.map(({ ref }) => ref)));
      await this.closeMissing(asks, pending);
      const start = starts.get(key);
      if (start) await this.create(start, pending, readAt);
    }
    this.lastRefs = refs;
    return waiting;
  }

  /** D-8. */
  private async closeMissing(asks: readonly SlackAskRecord[], pending: readonly PendingAsk[]): Promise<void> {
    for (const { id, kind, ref, state } of asks) {
      if (state === 'closed' || this.deps.asks.isWorking(id)) continue;
      const found = pending.some((ask) => ask.kind === kind && ask.ref === ref);
      const misses = found ? 0 : (this.misses.get(id) ?? 0) + 1;
      if (misses < 2) {
        this.misses.set(id, misses);
        continue;
      }
      this.misses.delete(id);
      await this.deps.asks.close(id, state === 'sending' ? 'sending' : 'open', 'elsewhere');
    }
  }

  private async create({ subject, person, record }: Start, pending: readonly PendingAsk[], readAt: number): Promise<void> {
    const { deps } = this;
    const key = keyOf(subject);
    const asks = (await deps.store.all()).filter((ask) => keyOf(ask.subject) === key);
    for (const { kind, ref } of pending) {
      const isPrompt = kind === 'permission' && ref.startsWith('sha256:');
      const stillThere = this.lastRefs.get(key)?.has(ref) ?? true;
      const known = asks.some(
        (ask) =>
          ask.kind === kind &&
          ask.ref === ref &&
          (!isPrompt || ask.closedAt === null || ask.closedAt >= readAt || (ask.dm === null && stillThere)),
      );
      if (known) continue;
      const id = deps.newId();
      const { installationId, key: threadKey, channel, threadTs } = record;
      await deps.store.update(
        id,
        () => ({
          id, installationId, person, thread: { key: threadKey, channel, threadTs }, subject, kind, ref,
          state: 'sending', dm: null, confirmSince: null, line: null, edit: null, createdAt: deps.now(), closedAt: null,
        }),
        deps.now(),
      );
    }
  }

  // ---- step 3 ----

  private async send(ask: SlackAskRecord, pending: PendingAsk): Promise<void> {
    const { deps } = this;
    const { id, installationId, person, subject } = ask;
    let allowed: boolean;
    try {
      allowed = await isSlackPersonAllowed(deps.installs, installationId, person);
    } catch {
      return this.log(id, 'allowlist_unread');
    }
    if (!allowed) return this.giveUp(ask, 'not_allowed');
    let dm: SlackAskRecord['dm'];
    try {
      const channel = await deps.api.openDirect(installationId, person);
      dm = { channel, ts: await deps.api.postDirect(installationId, channel, askMessage({ id, issueId: subject.issueId }, pending, { question: 0, waitedMs: null })) };
    } catch (error) {
      if (this.mayRetry(id, error)) return this.log(id, 'send_waits');
      return this.giveUp(ask, 'send_refused');
    }
    this.attempts.delete(id);
    const line = await this.lineOf(ask, 'asked');
    await this.change(id, { state: 'open', dm, line });
    if (pending.kind === 'question') deps.asks.shown(id, 0);
    this.log(id, 'sent');
  }

  /** The person cannot be asked in Slack. */
  private async giveUp(ask: SlackAskRecord, outcome: string): Promise<void> {
    this.attempts.delete(ask.id);
    const line = await this.lineOf(ask, 'unreachable');
    await this.change(ask.id, { state: 'closed', closedAt: this.deps.now(), line });
    this.log(ask.id, outcome);
  }

  /** D-4, D-5: the thread hears of the first ask of a subject only. */
  private async lineOf(ask: SlackAskRecord, line: 'asked' | 'unreachable'): Promise<SlackAskRecord['line']> {
    if (ask.thread.channel.startsWith('D')) return null;
    const earlier = (await this.deps.store.all()).some(
      (other) => other.id !== ask.id && other.state !== 'sending' && other.thread.key === ask.thread.key && keyOf(other.subject) === keyOf(ask.subject),
    );
    return earlier ? null : line;
  }

  private async postLine({ id, installationId, thread }: SlackAskRecord, line: 'asked' | 'unreachable'): Promise<void> {
    const text = line === 'asked' ? SLACK_TEXT.asked : SLACK_TEXT.askUnreachable;
    try {
      await this.deps.api.post(installationId, { channel: thread.channel, threadTs: thread.threadTs, text });
    } catch (error) {
      if (this.mayRetry(id, error)) return this.log(id, 'line_waits');
      this.log(id, 'line_refused');
    }
    this.attempts.delete(id);
    await this.change(id, { line: null });
  }

  private async retryEdit(ask: SlackAskRecord, edit: NonNullable<SlackAskRecord['edit']>): Promise<void> {
    try {
      await this.deps.asks.finishEdit(ask);
    } catch (error) {
      if (gaveNoAnswer(error)) throw new SlackNotReached();
      const attempts = edit.attempts + 1;
      this.log(ask.id, attempts < SLACK_ASK_MAX_ATTEMPTS ? 'edit_waits' : 'edit_given_up');
      await this.change(ask.id, { edit: attempts < SLACK_ASK_MAX_ATTEMPTS ? { ...edit, attempts } : null });
    }
  }

  /** Counts a failure that may pass. Throws `SlackNotReached` for one that is none. */
  private mayRetry(askId: string, error: unknown): boolean {
    if (gaveNoAnswer(error)) throw new SlackNotReached();
    const attempts = (this.attempts.get(askId) ?? 0) + 1;
    this.attempts.set(askId, attempts);
    return isSlackTransient(error) && attempts < SLACK_ASK_MAX_ATTEMPTS;
  }

  private async change(askId: string, change: Partial<SlackAskRecord>): Promise<void> {
    await this.deps.store.update(askId, (current) => current && { ...current, ...change }, this.deps.now());
  }

  private log(askId: string, outcome: string): void {
    this.deps.log(`[slack-ask] ${askId} ${outcome}`);
  }
}
