/**
 * Answers to the questions and permission requests sent as direct messages (PAN-6602 WI-3, FR-4, FR-5).
 *
 * `click` takes a button of an ask, and `reply` a message typed in the thread of an ask's direct
 * message. Both run inside the handler's `handle()`, so they only check what is on this machine: the
 * person is the one who started the work, the message is the ask's own, and the ask is open. Then they
 * write `answering` and return. A failed write throws, so the event comes again and nothing has run.
 *
 * The rest runs on one chain per ask: the person is still on the allowlist (asked of overdeck.ai each
 * time), the same ref still waits, and the subject's door takes the answer. Then the ask closes and one
 * fixed line replaces the direct message (D-13), or it goes back to `open` and the person hears why.
 *
 * - A permission is answered by a button only. A door that wants a late approval confirmed gets it only
 *   from **Allow anyway**, whose value differs from Allow's (D-10).
 * - The questions of a set are asked one at a time (D-12). The answers so far and the question that the
 *   message shows are in memory: a restart starts the set again. A typed reply counts only for the
 *   question this process knows the message shows, because it does not name the question it answers.
 *
 * `slack-ask-watch.ts` skips an ask that `isWorking`, and makes the change of a closed ask's message when
 * Slack was not reached here. Log lines are `[slack-ask] <ask id> <outcome>`: never a text or a name.
 */
import { answerFor, DeliveryQueue } from './delegation-agents.js';
import type { IntegrationInstalls } from './integration-installs.js';
import type { AskResult, PendingAsk, SlackAskSources } from './slack-ask-sources.js';
import type { SlackAskOutcome, SlackAskRecord, SlackAskState, SlackAskStore } from './slack-ask-store.js';
import { askMessage, closedAskMessage, plainSlackText, SLACK_TEXT, type AskValue } from './slack-request.js';
import { isSlackTransient, type SlackDirectMessage, type SlackWebApi } from './slack-web-api.js';

export interface SlackAsksDeps {
  readonly store: Pick<SlackAskStore, 'get' | 'all' | 'update'>;
  readonly api: Pick<SlackWebApi, 'post' | 'postEphemeral' | 'updateDirect'>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly sources: SlackAskSources;
  now(): number;
  log(line: string): void;
}

/** One click or message from Slack. For a click `threadTs` is the message that holds the button. */
export interface SlackAskEvent {
  readonly installationId: string;
  readonly channel: string;
  readonly threadTs: string;
  readonly requester: string;
  readonly text: string;
}

/** Is the person allowed to use Overdeck in this workspace now? Throws when overdeck.ai did not say. */
export async function isSlackPersonAllowed(installs: Pick<IntegrationInstalls, 'get'>, installationId: string, person: string): Promise<boolean> {
  const install = await installs.get('slack', installationId, { fresh: true });
  return install !== null && [install.installer, ...install.allowlist].some(({ id }) => id === person);
}

type Answer = AskValue | { readonly kind: 'typed'; readonly text: string };
type Question = Extract<PendingAsk, { kind: 'question' }>;

function isAt(ask: SlackAskRecord, event: SlackAskEvent): boolean {
  return ask.installationId === event.installationId && ask.dm?.channel === event.channel && ask.dm.ts === event.threadTs;
}

export class SlackAsks {
  private readonly chains = new DeliveryQueue();
  /** How many answers of an ask are being worked on. */
  private readonly working = new Map<string, number>();
  /** D-12: the answers so far of a set with several questions. */
  private readonly answers = new Map<string, readonly string[]>();
  /** The question that the direct message shows. */
  private readonly showing = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: SlackAsksDeps) {}

  isWorking(askId: string): boolean {
    return this.working.has(askId);
  }

  /** The direct message of the ask now shows this question. */
  shown(askId: string, question: number): void {
    this.showing.set(askId, question);
  }

  /** Resolves once every answer taken so far has settled (tests). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** Returns the outcome for the caller's log. Throws when the claim cannot be written. */
  async click(event: SlackAskEvent, value: AskValue): Promise<string> {
    const ask = await this.deps.store.get(value.askId);
    if (ask !== null && ask.person !== event.requester) return this.tell(event, SLACK_TEXT.askNotYours, 'ask_not_yours');
    if (ask === null || !isAt(ask, event) || ask.kind !== value.kind) return this.tell(event, SLACK_TEXT.askClosed, 'ask_closed');
    return this.take(event, ask, value);
  }

  /** Null when the thread is not that of an ask's direct message; the event is for somebody else then. */
  async reply(event: SlackAskEvent): Promise<string | null> {
    const ask = (await this.deps.store.all()).find((candidate) => isAt(candidate, event));
    if (ask === undefined) return null;
    if (ask.person !== event.requester) return this.tell(event, SLACK_TEXT.askNotYours, 'ask_not_yours');
    if (ask.state === 'closed') return this.tell(event, SLACK_TEXT.askClosed, 'ask_closed');
    if (ask.kind === 'permission') return this.tell(event, SLACK_TEXT.askUseButtons, 'ask_use_buttons');
    const text = plainSlackText(event.text.replace(/^\s*<@[^<>]*>/, '')).trim();
    if (text === '') return this.tell(event, SLACK_TEXT.askEmpty, 'ask_empty');
    return this.take(event, ask, { kind: 'typed', text });
  }

  /**
   * Closes the ask when it is still in the state `from`, then replaces its direct message. A change of the
   * message that did not get through stays in `edit`.
   */
  async close(askId: string, from: SlackAskState, outcome: SlackAskOutcome): Promise<void> {
    const { deps } = this;
    let closed: SlackAskRecord | null = null;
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
    this.answers.delete(askId);
    this.showing.delete(askId);
    this.log(askId, outcome);
    await this.finishEdit(closed).catch(() => this.log(askId, 'edit_waits'));
  }

  /** Makes the last change of a closed ask's message. Throws when a later try may get through. */
  async finishEdit({ id, installationId, dm, edit, subject }: SlackAskRecord): Promise<void> {
    if (dm === null || edit === null) return;
    try {
      await this.deps.api.updateDirect(installationId, dm, closedAskMessage(subject.issueId, edit.outcome));
    } catch (error) {
      if (isSlackTransient(error)) throw error;
      this.log(id, 'edit_refused');
    }
    await this.change(id, { edit: null });
  }

  /** Writes `answering`, then queues the delivery. */
  private async take(event: SlackAskEvent, ask: SlackAskRecord, answer: Answer): Promise<string> {
    const { deps, working } = this;
    const { id } = ask;
    const release = (): void => {
      const left = (working.get(id) ?? 1) - 1;
      if (left > 0) working.set(id, left);
      else working.delete(id);
    };
    working.set(id, (working.get(id) ?? 0) + 1);
    let state: SlackAskState = 'closed';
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
    if ((state as SlackAskState) !== 'open') {
      release();
      return (state as SlackAskState) === 'answering' ? this.tell(event, SLACK_TEXT.askBusy, 'ask_busy') : this.tell(event, SLACK_TEXT.askClosed, 'ask_closed');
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

  private async deliver(event: SlackAskEvent, ask: SlackAskRecord, answer: Answer): Promise<void> {
    const { deps } = this;
    let waiting: PendingAsk | undefined;
    try {
      if (!(await isSlackPersonAllowed(deps.installs, ask.installationId, ask.person))) return await this.reopen(event, ask, SLACK_TEXT.askNotAllowed, 'not_allowed');
      const all = await deps.sources.read(ask.subject, ask.kind === 'question' ? [ask.ref] : []);
      waiting = all.find(({ kind, ref }) => kind === ask.kind && ref === ask.ref);
    } catch {
      return this.reopen(event, ask, SLACK_TEXT.askFailed, 'not_checked');
    }
    if (waiting === undefined) return this.gone(event, ask);
    if (answer.kind === 'permission') return this.deliverPermission(event, ask, waiting, answer.choice);
    if (waiting.kind === 'question') return this.deliverAnswer(event, ask, waiting, answer);
  }

  private async deliverPermission(event: SlackAskEvent, ask: SlackAskRecord, waiting: PendingAsk, choice: 'allow' | 'deny' | 'confirm'): Promise<void> {
    const { deps } = this;
    const behavior = choice === 'deny' ? 'deny' : 'allow';
    const result = await deps.sources.answer(ask.subject, waiting, { behavior, confirmedSince: choice === 'confirm' ? ask.confirmSince : null });
    if (result.kind !== 'late') return this.settle(event, ask, result, behavior === 'allow' ? 'allowed' : 'denied');
    this.log(ask.id, 'late');
    await this.change(ask.id, { state: 'open', confirmSince: result.since });
    const waitedMs = Math.max(0, deps.now() - (Date.parse(result.since) || deps.now()));
    await this.show(event, ask, askMessage({ id: ask.id, issueId: ask.subject.issueId }, waiting, { question: 0, waitedMs }));
  }

  private async deliverAnswer(event: SlackAskEvent, ask: SlackAskRecord, waiting: Question, answer: Exclude<Answer, { kind: 'permission' }>): Promise<void> {
    const { id } = ask;
    const before = this.answers.get(id) ?? [];
    const index = before.length;
    let text: string | undefined;
    if (answer.kind === 'question') text = answer.question === index ? waiting.questions[index]?.options[answer.option]?.label : undefined;
    else if (waiting.questions.length === 1 || this.showing.get(id) === index) text = answerFor(waiting, index, answer.text);
    if (text === undefined) {
      if (answer.kind === 'typed') this.tell(event, SLACK_TEXT.askAgain, 'ask_again');
      this.log(id, 'shown_again');
      return this.ask(event, ask, waiting, index);
    }
    const answers = [...before, text];
    if (answers.length < waiting.questions.length) {
      this.answers.set(id, answers);
      this.log(id, 'next_question');
      return this.ask(event, ask, waiting, answers.length);
    }
    return this.settle(event, ask, await this.deps.sources.answer(ask.subject, waiting, { answers }), 'answered');
  }

  /** Opens the ask again with this question of its set. */
  private async ask(event: SlackAskEvent, ask: SlackAskRecord, waiting: Question, question: number): Promise<void> {
    this.showing.delete(ask.id);
    await this.change(ask.id, { state: 'open' });
    if (await this.show(event, ask, askMessage({ id: ask.id, issueId: ask.subject.issueId }, waiting, { question, waitedMs: null }))) this.shown(ask.id, question);
  }

  private async settle(event: SlackAskEvent, ask: SlackAskRecord, { kind }: AskResult, outcome: SlackAskOutcome): Promise<void> {
    if (kind === 'delivered') return this.close(ask.id, 'answering', outcome);
    if (kind === 'lost') return this.close(ask.id, 'answering', 'lost');
    if (kind === 'gone') return this.gone(event, ask);
    return this.reopen(event, ask, SLACK_TEXT.askFailed, 'door_failed');
  }

  private async gone(event: SlackAskEvent, ask: SlackAskRecord): Promise<void> {
    await this.close(ask.id, 'answering', 'elsewhere');
    this.tell(event, SLACK_TEXT.askClosed, 'ask_closed');
  }

  private async reopen(event: SlackAskEvent, ask: SlackAskRecord, text: string, outcome: string): Promise<void> {
    this.log(ask.id, outcome);
    await this.change(ask.id, { state: 'open' });
    this.tell(event, text, outcome);
  }

  /** Replaces the message of an open ask. When that fails, the person hears that they must try again. */
  private async show(event: SlackAskEvent, ask: SlackAskRecord, message: SlackDirectMessage): Promise<boolean> {
    if (ask.dm === null) return false;
    try {
      await this.deps.api.updateDirect(ask.installationId, ask.dm, message);
      return true;
    } catch {
      this.log(ask.id, 'not_shown');
      this.tell(event, SLACK_TEXT.askFailed, 'not_shown');
      return false;
    }
  }

  private async change(askId: string, change: Partial<SlackAskRecord>): Promise<void> {
    await this.deps.store.update(askId, (current) => current && { ...current, ...change }, this.deps.now());
  }

  /** A direct message has nobody else, and takes a normal post. Returns `outcome`. */
  private tell({ installationId, channel, threadTs, requester: user }: SlackAskEvent, text: string, outcome: string): string {
    const { api } = this.deps;
    const post = channel.startsWith('D') ? api.post(installationId, { channel, threadTs, text }) : api.postEphemeral(installationId, { channel, threadTs, user, text });
    // Tried once: the person sees that nothing changed and can click again.
    this.follow(post.catch(() => undefined));
    return outcome;
  }

  /** `work` never rejects. */
  private follow(work: Promise<void>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  private log(askId: string, outcome: string): void {
    this.deps.log(`[slack-ask] ${askId} ${outcome}`);
  }
}
