/**
 * Answers to the questions and permission requests that a chat provider sent (PAN-6602 WI-3, FR-4, FR-5;
 * shared since PAN-7719 WI-1).
 *
 * `click` takes the button of an ask, and an answer written in the message where the provider has a field
 * for it. It runs inside the handler's `handle()`, so it only checks what is on this machine: the person
 * is the one who started the work, the click comes from the place of the ask's own message (`isAt`), and
 * the ask is open. Then it writes `answering` and returns. A failed write throws, so the event comes
 * again and nothing has run.
 *
 * The rest runs on one chain per ask: the person is still on the allowlist (asked of overdeck.ai each
 * time), the same ref still waits, and the subject's door takes the answer. Then the ask closes and its
 * message keeps the question or the command and names the answer (PAN-7905), or it goes back to `open` and
 * the person hears why.
 *
 * The text of an ask is in memory only, as it was last read (`remember`): the ask file holds none of it. So
 * the message of an ask that ended while the dashboard was down, or whose last change waited through a
 * restart, gets one fixed line instead.
 *
 * - A permission is answered by a button only. A door that wants a late approval confirmed gets it only
 *   from **Allow anyway**, whose value differs from Allow's (D-10).
 * - The questions of a set are asked one at a time (D-12). The answers so far and the question that the
 *   message shows are in memory: a restart starts the set again. A written answer names the question it
 *   answers, or `null` where the provider cannot tell; it then counts only for the question that this
 *   process knows the message shows.
 *
 * The D numbers are those of PAN-6602. `chat-ask-watch.ts` skips an ask that `isWorking`, and makes the
 * change of a closed ask's message when the provider was not reached here. Log lines are
 * `[<log tag>] <ask id> <outcome>`: never a text or a name.
 */
import type { IntegrationProvider } from '@overdeck/contracts';

import { askView, closedAskView, type AskValue, type ChatAskTexts, type ChatAskView, type GivenAnswer } from './chat-ask-message.js';
import type { AskResult, ChatAskSources, PendingAsk } from './chat-ask-sources.js';
import type { ChatAskOutcome, ChatAskRecord, ChatAskState, ChatAskStore } from './chat-ask-store.js';
import { answerFor, DeliveryQueue } from './delegation-agents.js';
import type { IntegrationInstalls } from './integration-installs.js';

/** One click or message from the provider; the provider adds the place it came from. */
export interface ChatAskEvent {
  readonly installationId: string;
  readonly requester: string;
}

/** What a person answers. `question` is the index of the question that a written answer names, if any. */
export type ChatAnswer = AskValue | { readonly kind: 'typed'; readonly askId: string; readonly question: number | null; readonly text: string };

/** What the answers need of a provider. */
export interface ChatAskAnswerPort<E extends ChatAskEvent, R extends ChatAskRecord> {
  readonly provider: IntegrationProvider;
  /** Opens every log line. */
  readonly logTag: string;
  readonly texts: ChatAskTexts;
  /** The event comes from the place of the ask's message. */
  isAt(ask: R, event: E): boolean;
  /** Replaces the whole message of the ask, its buttons included. Called only with a `dm`. */
  update(ask: R, view: ChatAskView): Promise<void>;
  /** Only the person of the event sees it. `outcome` names the text. */
  tell(event: E, text: string, outcome: string): Promise<void>;
  /** A failure that a later try may not meet. */
  isTransient(error: unknown): boolean;
}

export interface ChatAsksDeps<E extends ChatAskEvent, R extends ChatAskRecord> {
  readonly store: Pick<ChatAskStore<R>, 'get' | 'update'>;
  readonly port: ChatAskAnswerPort<E, R>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly sources: ChatAskSources;
  now(): number;
  log(line: string): void;
}

/** Is the person allowed to use Overdeck through this connection now? Throws when overdeck.ai did not say. */
export async function isPersonAllowed(
  installs: Pick<IntegrationInstalls, 'get'>,
  provider: IntegrationProvider,
  installationId: string,
  person: string,
): Promise<boolean> {
  const install = await installs.get(provider, installationId, { fresh: true });
  return install !== null && [install.installer, ...install.allowlist].some(({ id }) => id === person);
}

type Question = Extract<PendingAsk, { kind: 'question' }>;

export class ChatAsks<E extends ChatAskEvent, R extends ChatAskRecord> {
  private readonly chains = new DeliveryQueue();
  /** How many answers of an ask are being worked on. */
  private readonly working = new Map<string, number>();
  /** D-12: the answers so far of a set with several questions. */
  private readonly answers = new Map<string, readonly string[]>();
  /** The question that the message shows. */
  private readonly showing = new Map<string, number>();
  /** The question or the command of an ask, as it was last read. */
  private readonly remembered = new Map<string, PendingAsk>();
  /** What the message of a closed ask shows, until its last change is made: every try shows the same. */
  private readonly closedViews = new Map<string, ChatAskView>();
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: ChatAsksDeps<E, R>) {}

  private get texts(): ChatAskTexts {
    return this.deps.port.texts;
  }

  isWorking(askId: string): boolean {
    return this.working.has(askId);
  }

  /** The message of the ask now shows this question. */
  shown(askId: string, question: number): void {
    this.showing.set(askId, question);
  }

  /** The ask waits with this text. */
  remember(askId: string, pending: PendingAsk): void {
    this.remembered.set(askId, pending);
  }

  /** The message of the ask gets no text any more. */
  forget(askId: string): void {
    this.remembered.delete(askId);
    this.closedViews.delete(askId);
  }

  /** Resolves once every answer taken so far has settled (tests). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** Returns the outcome for the caller's log. Throws when the claim cannot be written. */
  async click(event: E, answer: ChatAnswer): Promise<string> {
    const { texts } = this;
    const { store, port } = this.deps;
    const ask = await store.get(answer.askId);
    if (ask !== null && ask.person !== event.requester) return this.tell(event, texts.askNotYours, 'ask_not_yours');
    // The message can arrive although the call that sent it failed.
    if (ask !== null && ask.dm === null && ask.state === 'sending' && texts.askNotReady !== undefined) return this.tell(event, texts.askNotReady, 'ask_not_ready');
    const kind = answer.kind === 'permission' ? 'permission' : 'question';
    if (ask === null || !port.isAt(ask, event) || ask.kind !== kind || ask.state === 'closed') return this.tell(event, texts.askClosed, 'ask_closed');
    if (answer.kind === 'typed' && answer.text.trim() === '') return this.tell(event, texts.askEmpty, 'ask_empty');
    return this.take(event, ask, answer);
  }

  /**
   * Closes the ask when it is still in the state `from`, then replaces its message. A change of the
   * message that did not get through stays in `edit`. `given` is the answer that was given here, else null;
   * an ask that ended somewhere else looks for one.
   */
  async close(askId: string, from: ChatAskState, outcome: ChatAskOutcome, given: GivenAnswer | null = null): Promise<void> {
    const { deps } = this;
    const pending = this.remembered.get(askId);
    const answer = outcome === 'elsewhere' && pending !== undefined ? await this.givenElsewhere(askId, pending) : given;
    let closed: R | null = null;
    await deps.store.update(
      askId,
      (current) => {
        if (current?.state !== from) return null;
        closed = { ...current, state: 'closed', closedAt: deps.now(), edit: current.dm && { outcome, attempts: 0 } };
        return closed;
      },
      deps.now(),
    );
    if (closed === null) return;
    const { subject, edit } = closed as R;
    if (pending !== undefined && edit !== null) this.closedViews.set(askId, closedAskView(subject.issueId, outcome, { pending, given: answer }));
    this.remembered.delete(askId);
    this.answers.delete(askId);
    this.showing.delete(askId);
    this.log(askId, outcome);
    await this.finishEdit(closed).catch(() => this.log(askId, 'edit_waits'));
  }

  /** Null also when nobody can tell: the message then claims no answer. */
  private async givenElsewhere(askId: string, pending: PendingAsk): Promise<GivenAnswer | null> {
    try {
      const ask = await this.deps.store.get(askId);
      return ask === null ? null : await this.deps.sources.given(ask.subject, pending, ask.createdAt);
    } catch {
      return null;
    }
  }

  /** Makes the last change of a closed ask's message. Throws when a later try may get through. */
  async finishEdit(ask: R): Promise<void> {
    const { id, dm, edit, subject } = ask;
    if (dm === null || edit === null) return;
    const { port } = this.deps;
    try {
      await port.update(ask, this.closedViews.get(id) ?? closedAskView(subject.issueId, edit.outcome));
    } catch (error) {
      if (port.isTransient(error)) throw error;
      this.log(id, 'edit_refused');
    }
    await this.change(id, { edit: null });
    this.closedViews.delete(id);
  }

  /** Writes `answering`, then queues the delivery. */
  protected async take(event: E, ask: R, answer: ChatAnswer): Promise<string> {
    const { deps, working } = this;
    const { id } = ask;
    const release = (): void => {
      const left = (working.get(id) ?? 1) - 1;
      if (left > 0) working.set(id, left);
      else working.delete(id);
    };
    working.set(id, (working.get(id) ?? 0) + 1);
    let state: ChatAskState = 'closed';
    try {
      await deps.store.update(
        id,
        (current) => {
          state = current?.state ?? 'closed';
          return current?.state === 'open' ? { ...current, state: 'answering' } : null;
        },
        deps.now(),
      );
    } catch (error) {
      release();
      throw error;
    }
    // Read before the change above, so `open` means that this event has the ask now.
    if ((state as ChatAskState) !== 'open') {
      release();
      return (state as ChatAskState) === 'answering' ? this.tell(event, this.texts.askBusy, 'ask_busy') : this.tell(event, this.texts.askClosed, 'ask_closed');
    }
    this.follow(
      this.chains.run(id, async () => {
        try {
          await this.deliver(event, ask, answer);
        } catch {
          // The ask stays `answering`; the next pass of the watch opens it again.
          this.log(id, 'work_failed');
        } finally {
          release();
        }
      }),
    );
    return 'ask_taken';
  }

  private async deliver(event: E, ask: R, answer: ChatAnswer): Promise<void> {
    const { deps } = this;
    let waiting: PendingAsk | undefined;
    try {
      if (!(await isPersonAllowed(deps.installs, deps.port.provider, ask.installationId, ask.person))) return await this.reopen(event, ask, this.texts.askNotAllowed, 'not_allowed');
      const all = await deps.sources.read(ask.subject, ask.kind === 'question' ? [ask.ref] : []);
      waiting = all.find(({ kind, ref }) => kind === ask.kind && ref === ask.ref);
    } catch {
      return this.reopen(event, ask, this.texts.askFailed, 'not_checked');
    }
    if (waiting === undefined) return this.gone(event, ask);
    this.remember(ask.id, waiting);
    if (answer.kind === 'permission') return this.deliverPermission(event, ask, waiting, answer.choice);
    if (waiting.kind === 'question') return this.deliverAnswer(event, ask, waiting, answer);
  }

  private async deliverPermission(event: E, ask: R, waiting: PendingAsk, choice: 'allow' | 'deny' | 'confirm'): Promise<void> {
    const { deps } = this;
    const behavior = choice === 'deny' ? 'deny' : 'allow';
    const result = await deps.sources.answer(ask.subject, waiting, { behavior, confirmedSince: choice === 'confirm' ? ask.confirmSince : null });
    if (result.kind !== 'late') return this.settle(event, ask, result, behavior === 'allow' ? 'allowed' : 'denied', { behavior });
    this.log(ask.id, 'late');
    await this.change(ask.id, { state: 'open', confirmSince: result.since });
    const waitedMs = Math.max(0, deps.now() - (Date.parse(result.since) || deps.now()));
    await this.show(event, ask, askView({ id: ask.id, issueId: ask.subject.issueId }, waiting, { question: 0, waitedMs }));
  }

  private async deliverAnswer(event: E, ask: R, waiting: Question, answer: Exclude<ChatAnswer, { kind: 'permission' }>): Promise<void> {
    const { id } = ask;
    const before = this.answers.get(id) ?? [];
    const index = before.length;
    let text: string | undefined;
    if (answer.kind === 'question') text = answer.question === index ? waiting.questions[index]?.options[answer.option]?.label : undefined;
    else if (answer.question === null ? waiting.questions.length === 1 || this.showing.get(id) === index : answer.question === index) text = answerFor(waiting, index, answer.text);
    if (text === undefined) {
      if (answer.kind === 'typed') this.tell(event, this.texts.askAgain, 'ask_again');
      this.log(id, 'shown_again');
      return this.ask(event, ask, waiting, index);
    }
    const answers = [...before, text];
    if (answers.length < waiting.questions.length) {
      this.answers.set(id, answers);
      this.log(id, 'next_question');
      return this.ask(event, ask, waiting, answers.length);
    }
    return this.settle(event, ask, await this.deps.sources.answer(ask.subject, waiting, { answers }), 'answered', { answers });
  }

  /** Opens the ask again with this question of its set. */
  private async ask(event: E, ask: R, waiting: Question, question: number): Promise<void> {
    this.showing.delete(ask.id);
    await this.change(ask.id, { state: 'open' });
    if (await this.show(event, ask, askView({ id: ask.id, issueId: ask.subject.issueId }, waiting, { question, waitedMs: null }))) this.shown(ask.id, question);
  }

  private async settle(event: E, ask: R, { kind }: AskResult, outcome: ChatAskOutcome, given: GivenAnswer): Promise<void> {
    if (kind === 'delivered') return this.close(ask.id, 'answering', outcome, given);
    if (kind === 'lost') return this.close(ask.id, 'answering', 'lost');
    if (kind === 'gone') return this.gone(event, ask);
    return this.reopen(event, ask, this.texts.askFailed, 'door_failed');
  }

  private async gone(event: E, ask: R): Promise<void> {
    await this.close(ask.id, 'answering', 'elsewhere');
    this.tell(event, this.texts.askClosed, 'ask_closed');
  }

  private async reopen(event: E, ask: R, text: string, outcome: string): Promise<void> {
    this.log(ask.id, outcome);
    await this.change(ask.id, { state: 'open' });
    this.tell(event, text, outcome);
  }

  /** Replaces the message of an open ask. When that fails, the person hears that they must try again. */
  private async show(event: E, ask: R, view: ChatAskView): Promise<boolean> {
    if (ask.dm === null) return false;
    try {
      await this.deps.port.update(ask, view);
      return true;
    } catch {
      this.log(ask.id, 'not_shown');
      this.tell(event, this.texts.askFailed, 'not_shown');
      return false;
    }
  }

  private async change(askId: string, change: Partial<ChatAskRecord>): Promise<void> {
    await this.deps.store.update(askId, (current) => current && { ...current, ...change }, this.deps.now());
  }

  /** Returns `outcome`. */
  protected tell(event: E, text: string, outcome: string): string {
    // Tried once: the person sees that nothing changed and can click again.
    this.follow(this.deps.port.tell(event, text, outcome).catch(() => undefined));
    return outcome;
  }

  /** `work` never rejects. */
  private follow(work: Promise<void>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  private log(askId: string, outcome: string): void {
    this.deps.log(`[${this.deps.port.logTag}] ${askId} ${outcome}`);
  }
}
