/**
 * The questions and permission requests of the work that a chat provider started (PAN-6602 WI-4, FR-1 to
 * FR-3, FR-6; shared since PAN-7719 WI-1).
 *
 * The thread relay calls `pass` before it looks at the threads. One pass:
 *
 * 1. opens an ask again that is `answering` while this process does not work on it: a restart cut it off;
 * 2. reads every subject once: those of the asks that are not closed, and those of the live threads whose
 *    starter is known. An ask that two reads in a row did not find is closed as answered elsewhere
 *    (D-8); a failed read counts as nothing. What waits and has no ask gets one, in the state `sending`;
 * 3. sends the asks in `sending`, tells the threads, and makes the last changes of closed messages.
 *
 * The subjects are also the conversations that a place is tied to (`tied`, PAN-8481). The owner gets their questions,
 * and their permission requests only while they work on a message of the place: else each command at the desk would
 * notify. The thread of such an ask is `tie-message|<message id>`, or `tie|<tie id>` without a message: then nobody in
 * the place waits, and it hears nothing.
 *
 * A question that was asked without stopping (`holdsTurn`) is sent like any other, but never a reason to wait: `waitOf`
 * calls it `asked`, and `lastClosedAt` does not know it.
 *
 * The owner gets the message, whoever started the subject (PAN-7881): an answer is text for a model, and a
 * permission lets it act. The owner is the person who connected the provider, and overdeck.ai is asked again
 * right before the message goes. An open ask that went to somebody else, from before PAN-7881, is closed and
 * asked again.
 *
 * Others read the thread, so it hears nothing of an ask for 4 hours (`question-places.ts`, PAN-8481). When the ask still
 * waits then, sent or not, the thread gets one sentence without the question, and only once for a thread and subject
 * (D-5). An ask that is over before then leaves no trace there. With `showsQuestions` a question is posted there at once
 * instead; a permission request never is. A direct message, where the owner already is, gets neither (D-4); one of
 * somebody else gets both.
 *
 * A question and a channel request have ids of their own, so one ask is made for each, ever. A prompt has
 * only its text, and the same command can be asked again: a closed ask counts for it only while the
 * read may be older than the answer, or while the prompt that could not be sent is still on screen.
 *
 * A record is written before the message (D-7), so a crash between the two sends one message again.
 * Failures that may pass are tried 20 times; the provider not being reached is no failure and ends the
 * pass. The D numbers are those of PAN-6602. Log lines are `[<log tag>] <ask id> <outcome>`.
 */
import type { IntegrationProvider, IntegrationUser } from '@overdeck/contracts';

import { showsQuestionsInSharedPlaces } from '../../../lib/integrations/outgoing-settings.js';
import { askedInPlace, askView, type ChatAskView } from './chat-ask-message.js';
import { type ChatAskSources, holdsTurn, type PendingAsk } from './chat-ask-sources.js';
import type { ChatAskRecord, ChatAskShared, ChatAskStore, ChatAskSubject } from './chat-ask-store.js';
import type { ChatAskEvent, ChatAsks } from './chat-asks.js';
import { CHAT_ASK_SETTLE_MS, ChatNotReached, type ChatAskWait, type ChatRelayAsks } from './chat-thread-relay.js';
import type { ChatThreadRecord } from './chat-threads.js';
import type { TiedWork } from './chat-ties.js';
import type { IntegrationInstalls } from './integration-installs.js';
import { isQuestionOverdue, WAITS_FOR_OPERATOR } from './question-places.js';

export const CHAT_ASK_MAX_ATTEMPTS = 20;
const TIE_KEY = 'tie|';
const TIE_MESSAGE_KEY = 'tie-message|';

/** The thread key of an ask of a tied conversation. */
export function tiedThreadKey({ messageId, tieId }: Pick<TiedWork, 'messageId' | 'tieId'>): string {
  return messageId === null ? `${TIE_KEY}${tieId}` : `${TIE_MESSAGE_KEY}${messageId}`;
}

/** What sending the asks needs of a provider. `R` is its ask record and `T` its thread record. */
export interface ChatAskSendPort<R extends ChatAskRecord, T extends ChatThreadRecord> {
  readonly provider: IntegrationProvider;
  /** Opens every log line. */
  readonly logTag: string;
  /** The record of a new ask of the work in `thread`; its `dm` is null. */
  newRecord(shared: ChatAskShared, thread: T): R;
  /** The record of a new ask of a tied conversation, under `tiedThreadKey`; its `dm` is null. */
  tiedRecord(shared: ChatAskShared, work: TiedWork): R;
  /** The work started in a direct message, where the person already is, so no line is posted there. */
  inDirect(ask: R): boolean;
  /** Sends the message to the person of the ask and to nobody else, and says where it is. */
  send(ask: R, view: ChatAskView): Promise<NonNullable<R['dm']>>;
  /** Posts what everybody may read in the thread of the work. `markdown` comes from a model and is cleaned first. */
  postLine(ask: R, post: { readonly text: string } | { readonly markdown: string }): Promise<void>;
  /** A failure that a later try may not meet. */
  isTransient(error: unknown): boolean;
  /** The provider, or overdeck.ai on the way to it, gave no answer: no failure is counted. */
  notReached(error: unknown): boolean;
}

export interface ChatAskWatchDeps<R extends ChatAskRecord, T extends ChatThreadRecord> {
  readonly store: Pick<ChatAskStore<R>, 'all' | 'update'>;
  readonly asks: Pick<ChatAsks<ChatAskEvent, R>, 'isWorking' | 'close' | 'finishEdit' | 'shown' | 'remember' | 'forget'>;
  readonly port: ChatAskSendPort<R, T>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly sources: Pick<ChatAskSources, 'read'>;
  /** The conversations that the provider's places are tied to. Absent: none. */
  tied?(): Promise<readonly TiedWork[]>;
  /** The owner wants questions in the threads too. Default: the setting. */
  showsQuestions?(): boolean;
  now(): number;
  newId(): string;
  log(line: string): void;
}

/** A subject that a thread started, who started it, and the thread that gets the line; or one that a place is tied to. */
type Start<T> = { readonly subject: ChatAskSubject } & (
  | { readonly startedBy: string; readonly at: number; readonly record: T }
  | { readonly tie: TiedWork }
);

function keyOf({ kind, name }: ChatAskSubject): string {
  return `${kind}:${name}`;
}

/**
 * D-3: the subjects with a known starter; of two threads that started one agent, the newest start. A thread stands
 * before a tie, and of two ties of one conversation the one whose message it works on.
 */
function startsOf<T extends ChatThreadRecord>(records: readonly T[], tied: readonly TiedWork[]): Map<string, Start<T>> {
  const starts = new Map<string, Start<T>>();
  for (const tie of [...tied].sort((a, b) => Number(b.messageId !== null) - Number(a.messageId !== null))) {
    const subject: ChatAskSubject = { kind: 'conversation', name: tie.conversation, issueId: null };
    if (!starts.has(keyOf(subject))) starts.set(keyOf(subject), { subject, tie });
  }
  const add = (start: Extract<Start<T>, { record: T }>): void => {
    const key = keyOf(start.subject);
    const before = starts.get(key);
    if (before === undefined || 'tie' in before || before.at < start.at) starts.set(key, start);
  };
  for (const record of records) {
    const { issue, conversation } = record;
    if (issue?.startedBy) {
      const { issueId, startedBy } = issue;
      for (const role of ['agent', 'planning']) {
        add({ subject: { kind: 'agent', name: `${role}-${issueId.toLowerCase()}`, issueId }, startedBy: startedBy.user, at: startedBy.at, record });
      }
    }
    if (conversation?.startedBy) {
      add({ subject: { kind: 'conversation', name: conversation.name, issueId: null }, startedBy: conversation.startedBy, at: record.createdAt, record });
    }
  }
  return starts;
}

function openQuestions(asks: readonly ChatAskRecord[]): string[] {
  return asks.filter((ask) => ask.state !== 'closed' && ask.kind === 'question').map((ask) => ask.ref);
}

export class ChatAskWatch<R extends ChatAskRecord, T extends ChatThreadRecord> implements ChatRelayAsks<T> {
  /** How many reads in a row did not find an ask. */
  private readonly misses = new Map<string, number>();
  /** The failed sends and thread lines of an ask. */
  private readonly attempts = new Map<string, number>();
  /** The refs that the last read of a subject found. */
  private lastRefs = new Map<string, ReadonlySet<string>>();

  constructor(private readonly deps: ChatAskWatchDeps<R, T>) {}

  /** Throws `ChatNotReached` when the rest must wait for the next tick. */
  async pass(records: readonly T[]): Promise<void> {
    // Ties that cannot be read must not hold up the threads.
    const tied = (await this.deps.tied?.().catch(() => [])) ?? [];
    const waiting = await this.readSubjects(startsOf(records, tied));
    for (const ask of await this.deps.store.all()) {
      if (ask.state !== 'sending') continue;
      const pending = waiting.get(keyOf(ask.subject))?.find(({ kind, ref }) => kind === ask.kind && ref === ask.ref);
      if (pending !== undefined) await this.send(ask, pending);
    }
    for (const ask of await this.deps.store.all()) {
      if (ask.line !== null) await this.tellThread(ask, waiting.get(keyOf(ask.subject)));
      if (ask.edit !== null && !this.deps.asks.isWorking(ask.id)) await this.retryEdit(ask, ask.edit);
    }
  }

  async waitOf(conversation: string): Promise<ChatAskWait> {
    const asks = await this.asksOf(conversation);
    let pending: readonly PendingAsk[] | null;
    try {
      pending = await this.deps.sources.read({ kind: 'conversation', name: conversation, issueId: null }, openQuestions(asks));
    } catch {
      pending = null;
    }
    if (pending?.some(({ ref }) => holdsTurn(ref))) return 'pending';
    if (asks.some(({ state, ref }) => state !== 'closed' && holdsTurn(ref))) return 'open';
    if (pending === null) return 'unread';
    // Just answered, it is not in the list any more, and the transcript may not show the answer yet.
    const settles = asks.some(({ ref, closedAt }) => !holdsTurn(ref) && (closedAt === null || this.deps.now() - closedAt < CHAT_ASK_SETTLE_MS));
    return pending.length > 0 || settles ? 'asked' : 'clear';
  }

  async lastClosedAt(conversation: string): Promise<number | null> {
    const times = (await this.asksOf(conversation)).flatMap(({ ref, closedAt }) => (closedAt === null || !holdsTurn(ref) ? [] : [closedAt]));
    return times.length === 0 ? null : Math.max(...times);
  }

  private async asksOf(conversation: string): Promise<R[]> {
    return (await this.deps.store.all()).filter(({ subject }) => subject.kind === 'conversation' && subject.name === conversation);
  }

  /** Null when the provider is not connected any more, and undefined when nobody can tell now. */
  private ownerOf(installationId: string, options?: { readonly fresh: true }): Promise<IntegrationUser | null | undefined> {
    return this.deps.installs.get(this.deps.port.provider, installationId, options).then((install) => install?.installer ?? null, () => undefined);
  }

  // ---- steps 1 and 2: nothing here calls the provider, but the last change of a closed message ----

  private async readSubjects(starts: ReadonlyMap<string, Start<T>>): Promise<Map<string, readonly PendingAsk[]>> {
    const { deps } = this;
    const subjects = new Map<string, ChatAskSubject>();
    for (const ask of await deps.store.all()) {
      if (ask.state === 'closed') {
        // One that could not be sent is closed while its question still waits.
        if (ask.line !== null) subjects.set(keyOf(ask.subject), ask.subject);
        continue;
      }
      if (ask.state === 'answering') {
        await deps.store.update(ask.id, (current) => (current?.state === 'answering' && !deps.asks.isWorking(ask.id) ? { ...current, state: 'open' } : null), deps.now());
      }
      const owner = await this.ownerOf(ask.installationId);
      if (owner && owner.id !== ask.person && !deps.asks.isWorking(ask.id)) {
        // The message is with somebody else now, so it keeps none of the text.
        deps.asks.forget(ask.id);
        await deps.asks.close(ask.id, ask.state === 'sending' ? 'sending' : 'open', 'elsewhere');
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
      this.remember(asks, pending);
      await this.closeMissing(asks, pending);
      const start = starts.get(key);
      if (start) await this.create(start, pending, readAt);
    }
    this.lastRefs = refs;
    return waiting;
  }

  /** The text of each open ask that the read found, for the message that replaces it once it is closed. */
  private remember(asks: readonly R[], pending: readonly PendingAsk[]): void {
    for (const { id, kind, ref, state } of asks) {
      if (state === 'closed') continue;
      const found = pending.find((ask) => ask.kind === kind && ask.ref === ref);
      if (found !== undefined) this.deps.asks.remember(id, found);
    }
  }

  /** D-8. */
  private async closeMissing(asks: readonly R[], pending: readonly PendingAsk[]): Promise<void> {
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

  private async create(start: Start<T>, found: readonly PendingAsk[], readAt: number): Promise<void> {
    const { deps } = this;
    const { subject } = start;
    const tie = 'tie' in start ? start.tie : null;
    const pending = tie?.messageId === null ? found.filter(({ kind }) => kind === 'question') : found;
    if (pending.length === 0) return;
    const { installationId } = 'tie' in start ? start.tie : start.record;
    const owner = await this.ownerOf(installationId);
    if (owner === undefined) return;
    // The owner started the work of a tie. In a thread the ask is made without one all the same, and `send` tells it.
    const startedBy = 'tie' in start ? owner?.id : start.startedBy;
    const person = owner?.id ?? startedBy;
    if (person === undefined) return;
    const key = keyOf(subject);
    const asks = (await deps.store.all()).filter((ask) => keyOf(ask.subject) === key);
    for (const { kind, ref } of pending) {
      const isPrompt = kind === 'permission' && ref.startsWith('sha256:');
      const stillThere = this.lastRefs.get(key)?.has(ref) ?? true;
      const known = asks.some(
        (ask) =>
          ask.kind === kind &&
          ask.ref === ref &&
          ask.person === person &&
          (!isPrompt || ask.closedAt === null || ask.closedAt >= readAt || (ask.dm === null && stillThere)),
      );
      if (known) continue;
      const id = deps.newId();
      const shared: ChatAskShared = {
        id, installationId, person, ...(startedBy === person ? {} : { startedByOther: true as const }), subject, kind, ref,
        state: 'sending', confirmSince: null, line: null, edit: null, createdAt: deps.now(), closedAt: null,
      };
      await deps.store.update(id, () => ('tie' in start ? deps.port.tiedRecord(shared, start.tie) : deps.port.newRecord(shared, start.record)), deps.now());
    }
  }

  // ---- step 3 ----

  private async send(ask: R, pending: PendingAsk): Promise<void> {
    const { deps } = this;
    const { id, installationId, person, subject } = ask;
    const owner = await this.ownerOf(installationId, { fresh: true });
    if (owner === undefined) return this.log(id, 'owner_unread');
    if (owner?.id !== person) return this.giveUp(ask, 'not_the_owner');
    let dm: R['dm'];
    deps.asks.remember(id, pending);
    try {
      dm = await deps.port.send(ask, askView({ id, issueId: subject.issueId }, pending, { question: 0, waitedMs: null }));
    } catch (error) {
      if (this.mayRetry(id, error)) return this.log(id, 'send_waits');
      return this.giveUp(ask, 'send_refused');
    }
    this.attempts.delete(id);
    await this.change(id, { state: 'open', dm, line: this.hasListeners(ask) ? 'asked' : null });
    if (pending.kind === 'question') deps.asks.shown(id, 0);
    this.log(id, 'sent');
  }

  /** The person cannot be asked in the provider. */
  private async giveUp(ask: R, outcome: string): Promise<void> {
    this.attempts.delete(ask.id);
    this.deps.asks.forget(ask.id);
    await this.change(ask.id, { state: 'closed', closedAt: this.deps.now(), line: this.hasListeners(ask) ? 'unreachable' : null });
    this.log(ask.id, outcome);
  }

  /** D-4: somebody else than the owner can read the thread, and waits there. */
  private hasListeners(ask: R): boolean {
    return !this.deps.port.inDirect(ask) && !ask.thread.key.startsWith(TIE_KEY);
  }

  /** `pending` is what the subject waits for now; undefined when this pass could not read it. */
  private async tellThread(ask: R, pending: readonly PendingAsk[] | undefined): Promise<void> {
    const { id, state } = ask;
    if (pending === undefined || state === 'answering') return;
    const found = pending.find(({ kind, ref }) => kind === ask.kind && ref === ask.ref);
    // Answered, or over in another way. An open ask that one read did not find may still wait (D-8).
    if (state === 'closed' && (ask.dm !== null || found === undefined)) return this.change(id, { line: null });
    if (found === undefined) return;
    if (found.kind === 'question' && this.showsQuestions()) {
      const owner = (await this.ownerOf(ask.installationId))?.name || null;
      if (await this.postLine(ask, { markdown: askedInPlace(found, owner) })) await this.change(id, { line: null });
      return;
    }
    if (!isQuestionOverdue(ask.createdAt, this.deps.now())) return;
    const isTold = (await this.deps.store.all()).some((other) => other.told && other.thread.key === ask.thread.key && keyOf(other.subject) === keyOf(ask.subject));
    if (isTold) return this.change(id, { line: null });
    if (await this.postLine(ask, { text: WAITS_FOR_OPERATOR })) await this.change(id, { line: null, told: true });
  }

  /** A setting that cannot be read shows nothing. */
  private showsQuestions(): boolean {
    try {
      return (this.deps.showsQuestions ?? showsQuestionsInSharedPlaces)();
    } catch {
      return false;
    }
  }

  /** False while the post has to be tried again. One that the provider refuses is over. */
  private async postLine(ask: R, post: { readonly text: string } | { readonly markdown: string }): Promise<boolean> {
    const { id } = ask;
    try {
      await this.deps.port.postLine(ask, post);
    } catch (error) {
      if (this.mayRetry(id, error)) {
        this.log(id, 'line_waits');
        return false;
      }
      this.log(id, 'line_refused');
    }
    this.attempts.delete(id);
    return true;
  }

  private async retryEdit(ask: R, edit: NonNullable<ChatAskRecord['edit']>): Promise<void> {
    try {
      await this.deps.asks.finishEdit(ask);
    } catch (error) {
      if (this.deps.port.notReached(error)) throw new ChatNotReached();
      const attempts = edit.attempts + 1;
      this.log(ask.id, attempts < CHAT_ASK_MAX_ATTEMPTS ? 'edit_waits' : 'edit_given_up');
      if (attempts >= CHAT_ASK_MAX_ATTEMPTS) this.deps.asks.forget(ask.id);
      await this.change(ask.id, { edit: attempts < CHAT_ASK_MAX_ATTEMPTS ? { ...edit, attempts } : null });
    }
  }

  /** Counts a failure that may pass. Throws `ChatNotReached` for one that is none. */
  private mayRetry(askId: string, error: unknown): boolean {
    if (this.deps.port.notReached(error)) throw new ChatNotReached();
    const attempts = (this.attempts.get(askId) ?? 0) + 1;
    this.attempts.set(askId, attempts);
    return this.deps.port.isTransient(error) && attempts < CHAT_ASK_MAX_ATTEMPTS;
  }

  private async change(askId: string, change: Partial<ChatAskRecord>): Promise<void> {
    await this.deps.store.update(askId, (current) => current && { ...current, ...change }, this.deps.now());
  }

  private log(askId: string, outcome: string): void {
    this.deps.log(`[${this.deps.port.logTag}] ${askId} ${outcome}`);
  }
}
