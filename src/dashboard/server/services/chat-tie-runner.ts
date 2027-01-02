/**
 * Brings the messages of tied chat places to their conversations and the answers back (PAN-7880 WI-2).
 *
 * One runner for the process, because messages of Slack and Google Chat can wait for one conversation
 * (D-2). It works while messages are in the store (`chat-ties.ts`), every 5 seconds, oldest first for each
 * conversation. One that is on its way blocks the next, so two never land in one turn; one that is
 * `answered` blocks nothing.
 *
 * 1. `waiting`: the tie's conversation is resolved. One that is gone, or that the operator stopped on
 *    purpose, ends the message. Else it waits until the conversation is free, and its place hears nothing of
 *    that (PAN-8249). A source that cannot be read counts as not free. Its files (PAN-7891) are loaded
 *    meanwhile, and no pass waits for them, because a pass serves every tie. After a day it is given up, and
 *    its thread hears that.
 * 2. `sending` is written before the delivery. A session that ended is resumed first, without the resume
 *    notice, so our message is the only one of its turn. The files are copied just before the delivery, and a
 *    copy whose message did not arrive is deleted. What certainly did not arrive waits again, at most
 *    20 times.
 * 3. A `sending` that a restart left, or whose result nobody knows, is never sent again: its id in the
 *    transcript makes it `sent`, and without it after 5 minutes it is lost.
 * 4. `sent`: the turn is over when two passes in a row see the same finished last message. One that was cut
 *    off, or that ended with the notice of a usage limit, has no answer. The answer is
 *    written before it is posted, so what the operator says later cannot change it (`chat-tie-answer.ts`).
 *    A message that its idle conversation does not show after 5 minutes is lost, as in rule 3.
 *    A turn that ended at a question for the operator, which the conversation asked without stopping, has no answer
 *    while that question is open, and waits like one that a question holds (PAN-8481).
 *    A conversation that works says nothing, however long it takes (PAN-8484), and neither does one that waits for its
 *    operator: the ask watch tells the place when that is long overdue (`chat-ask-watch.ts`, PAN-8481). A status line
 *    from before that, which says so, is deleted as soon as the conversation goes on.
 *    The answer to an approved message is offered to the approval gate first (PAN-7881). When the owner
 *    wants to see it before anybody else, the gate keeps it and posts it later.
 *    The end of a message that opened its thread (`asked`) is posted in the place itself, below a line that
 *    names the question: Google Chat folds the replies of a thread away (PAN-7990). Every line before the end
 *    stays in the thread. When the message quoted another one, the line names that one. The end of a message
 *    whose quote was not passed on says so above the answer (PAN-8023).
 *    An answer whose conversation named files (PAN-8250) waits for the owner too, whoever asked, and the gate posts
 *    the files with it. Every other end of the message deletes them.
 *    When something else spoke in the turn, nobody can say whose answer it is, so it is never posted by itself: the
 *    gate keeps it for an owner who wants to see it first, and shows in the thread that it waits. Else the
 *    conversation is asked to send it by itself (PAN-8465), and the place hears nothing of that (PAN-8503). The
 *    message is `owed` then and holds up nothing. A conversation that stays free for 10 minutes after the request,
 *    or whose session ends, without preparing that answer is reminded once. When nothing comes after that either, or
 *    it is gone, or a day has passed, the thread reads that no answer came.
 *    An answer in a Google Chat space ends with how to answer (PAN-8019): until every other person who may write
 *    there has mentioned Overdeck once, or three answers said it. A line that is no answer never carries it.
 * 5. A post that fails for now is tried 20 times. A provider that is not reached counts as no failure. A status
 *    that was refused is written to `told`, and a message with a status there gets no other one.
 *
 * `resend` posts an answer once more because an admin asked for it (PAN-7990). It is no message on its way, so
 * nothing is stored, and nothing is tried again.
 *
 * Log lines are `[chat-ties] <message or tie id> <outcome>`: never a text, a name or a token.
 */
import { randomUUID } from 'node:crypto';

import type { ChatFileRef } from '@overdeck/contracts';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { knownNotTyped } from '../../../lib/overdeck/door-answer.js';
import type { KeptAnswer } from './approval-answer-files.js';
import { approvalGate, type ApprovalGate } from './approval-gate.js';
import { AnswerFiles, foldersOfConversation, hidesSecret, keptFiles } from './chat-answer-files.js';
import { afterDoor, chatFileDoors, noteFiles, type ChatFileDoors } from './chat-file-delivery.js';
import { ONLY_FILES, withNotAttached, withNotSent } from './chat-file-lines.js';
import { chatFileRefs, chatFiles, NO_CHAT_FILES, type ChatFileLoader, type ChatFiles, type ChatFileSet, type LeftChatFile } from './chat-files.js';
import { PreparedMessages } from './chat-prepared-messages.js';
import { leftOutLine, type ChatName } from './chat-request.js';
import type { TieAnswer } from './chat-tie-answer.js';
import { defaultTieDoors, type TieConversation, type TieDoors } from './chat-tie-doors.js';
import { lookCommand } from './chat-tie-look.js';
import { type ChatReactions, chatReactions } from './chat-reactions.js';
import { chatStatusLines, type ChatQuestion, type ChatStatusLines, type ChatStatusPost } from './chat-status-line.js';
import { mixedNotice, mixedReminder, questionLine, tiedMessage, tieText, type TieLine } from './chat-tie-text.js';
import { ChatTies, ChatTieStore, answerFileKey, fileKeyOf, type ChatTie, type ChatTieProvider, type EndedTie, type TiedMessage } from './chat-ties.js';
import type { ChatRelayPost } from './chat-thread-relay.js';
import type { IntegrationInstalls } from './integration-installs.js';

export const TIE_TICK_MS = 5_000;
export const TIE_MAX_ATTEMPTS = 20;
/** How long a delivery of unknown result may take to show in the transcript. */
export const TIE_CONFIRM_MS = 5 * 60_000;
export const TIE_GIVE_UP_MS = 24 * 3_600_000;
/** How long a conversation may be free without sending an answer that it was asked for (PAN-8503). */
export const TIE_OWED_MS = 10 * 60_000;
/** The same for one whose session ended. */
export const TIE_OWED_ENDED_MS = 60_000;
/** How many passes in a row must see a turn that is over. */
const QUIET_PASSES = 2;

export interface ChatTieTarget {
  readonly installationId: string;
  readonly place: string;
  readonly thread: string | null;
  readonly messageId: string;
}

/** How one provider is posted to; its relay file defines it. */
export interface ChatTiePort {
  readonly name: ChatName;
  post(to: ChatTieTarget, post: ChatRelayPost): Promise<void>;
  /** How the status line of a question is posted and deleted (PAN-8249). */
  statusPost(to: ChatTieTarget & { readonly eventId: string }): ChatStatusPost;
  /** Loads one file of a message. Absent: the provider names no files. */
  loadFile?(at: Pick<ChatTieTarget, 'installationId' | 'place'>, ref: ChatFileRef): ReturnType<ChatFileLoader>;
  /** The answer without secrets and without anything that notifies people. */
  safeAnswer(text: string): string;
  /** How to answer, for the end of an answer. Absent: the provider needs no such line. */
  readonly answerHint?: string;
  /** A failed post that a later try may not meet. */
  isTransient(error: unknown): boolean;
  /** The provider, or overdeck.ai on the way to it, gave no answer: no failure is counted. */
  notReached(error: unknown): boolean;
  resting(): boolean;
  /** The opt-in. */
  enabled(): Promise<boolean>;
}

export interface ChatTieRunnerDeps {
  readonly ties: ChatTies;
  readonly doors: TieDoors;
  readonly files: Pick<ChatFiles, 'load' | 'view' | 'read' | 'forget'>;
  readonly fileDoors: Pick<ChatFileDoors, 'toConversation'>;
  readonly answerFiles: AnswerFiles;
  /** The one status line of a question; the approval gate writes to the same one. */
  readonly status: Pick<ChatStatusLines, 'shown' | 'clear'>;
  /** 👍 on the message in its place, when the conversation has read it (PAN-8485). */
  readonly reactions: Pick<ChatReactions, 'startsWhen'>;
  now(): number;
  log(line: string): void;
  /** Keeps the answer to a message that the owner approved with "Show me the answer first". False: post it. */
  readonly holdAnswer: ApprovalGate['holdAnswer'];
  /** Keeps the answer of a turn in which something else spoke, or one with files. False: nobody can send it later. */
  readonly keepAnswer: ApprovalGate['keepAnswer'];
  /** The operator looks at the answer to this message before it goes out (PAN-8465). */
  readonly looksFirst: ApprovalGate['looksFirst'];
  readonly showFirst: ApprovalGate['showFirst'];
  readonly sendPrepared: ApprovalGate['sendPrepared'];
  /** Keeps a message that a conversation prepared by itself (PAN-8348). */
  readonly keepPrepared: ApprovalGate['keepPrepared'];
  /** The writer may ask for work in the place of this tie (PAN-8477). Asked at the delivery. */
  readonly mayStartWork: ApprovalGate['mayStartWork'];
  /** Ends what the owner switched on for messages that go out by themselves in this place (PAN-8410). */
  readonly forgetPlace: ApprovalGate['forgetPlace'];
  /** A post that the provider refused; `conversationId` is where its answer can be read. */
  refused(provider: ChatTieProvider, conversation: string | null): void;
}

/**
 * What became of an answer that was sent again. `off`: the opt-in. `offline`: nothing was sent. `unsure`: the
 * provider did not confirm the post, which may be there.
 */
export type Resent = 'posted' | 'off' | 'offline' | 'unsure' | 'refused';

interface Job {
  readonly message: TiedMessage;
  readonly tie: ChatTie;
}

/**
 * What one pass knows of a turn. `last`: it is over, and so is the session. `cut`: it ended without being
 * finished, so what it wrote is no answer. `unread`: this pass could not look.
 */
type Turn = 'over' | 'last' | 'cut' | 'open' | 'pending' | 'unread';

/** What the thread hears about the files of the message; null when all of them went along. */
function leftLineOf({ files, left, fileRefs }: TiedMessage): string | null {
  if (files === 0) return null;
  return left === undefined && fileRefs === undefined ? tieText('files', '') : leftOutLine(left ?? []);
}

/** What the gate keeps with an answer: the files that its conversation named, and whether `raw`, its text before secrets were hidden, had one. */
function factsToKeep(tie: ChatTie, { id, conversation }: TiedMessage, files: ChatFileSet | null, raw: string): KeptAnswer {
  return {
    ...(conversation === null ? {} : { conversation }),
    ...(files === null ? {} : { files: keptFiles(answerFileKey(tie, id), files) }),
    ...(hidesSecret(raw, files?.left ?? []) ? { secret: true } : {}),
  };
}

function lineText(message: TiedMessage, line: TieLine, place: string): string {
  return (line === 'files' ? leftLineOf(message) : null) ?? tieText(line, place);
}

export class ChatTieRunner {
  private readonly ports = new Map<ChatTieProvider, ChatTiePort>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  /** Something came in while a pass ran. */
  private woken = false;
  private stopped = false;
  /** The failed posts of a message, by its id and what is posted. */
  private readonly failures = new Map<string, number>();
  /** The same end of a turn, seen in so many passes in a row, by message. */
  private readonly quiet = new Map<string, { readonly mark: string; readonly passes: number }>();
  /** The end of a turn that was only a question for the operator, by message. */
  private readonly atQuestion = new Map<string, string>();
  /** The last message of the transcript that did not hold the marker, by message. */
  private readonly unseen = new Map<string, string | null>();
  /** Since when the conversation is free and owes an answer, by message. */
  private readonly owedSince = new Map<string, number>();
  /** The providers that this pass did not reach, and the ones that are switched on. */
  private unreached = new Set<ChatTieProvider>();
  private enabled = new Map<ChatTieProvider, boolean>();

  /** The messages that a conversation prepares for its places (PAN-8348). */
  readonly preparedMessages: PreparedMessages;

  constructor(private readonly deps: ChatTieRunnerDeps) {
    const { ties, doors, answerFiles, files, keepPrepared, sendPrepared, showFirst, now } = deps;
    this.preparedMessages = new PreparedMessages({
      ties, answerFiles, files, keepPrepared, sendPrepared, showFirst, now,
      resolve: (name) => doors.resolve(name),
      port: ({ provider }) => this.ports.get(provider) ?? null,
      hintFor: async ({ provider, id }) => {
        const port = this.ports.get(provider);
        return port === undefined ? '' : this.hintFor(port, id);
      },
    });
  }

  get ties(): ChatTies {
    return this.deps.ties;
  }

  /** The files that a conversation names for its answers. */
  get answerFiles(): AnswerFiles {
    return this.deps.answerFiles;
  }

  /** Returns the function that takes the provider out again. */
  register(provider: ChatTieProvider, port: ChatTiePort): () => void {
    this.ports.set(provider, port);
    this.wake();
    return () => {
      if (this.ports.get(provider) === port) this.ports.delete(provider);
    };
  }

  /** Makes a pass now, unless one runs or is due. */
  wake(): void {
    this.woken = this.running !== null;
    if (this.stopped || this.timer !== null || this.running !== null) return;
    void this.pass();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One pass over every message; the next one is due 5 seconds later while any is left. */
  pass(): Promise<void> {
    this.running ??= this.work()
      .catch(() => this.deps.log('[chat-ties] pass_failed'))
      .then(async () => {
        const left = await Promise.all([this.deps.ties.messages(), this.deps.ties.notices()]).then(([jobs, notices]) => jobs.length > 0 || notices.length > 0, () => true);
        this.running = null;
        if (this.stopped || !(left || this.woken) || this.timer !== null) return;
        this.woken = false;
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.pass();
        }, TIE_TICK_MS);
        this.timer.unref?.();
      });
    return this.running;
  }

  /** Tells each thread that had an open message that its place is not connected any more. */
  async disconnected({ tie, messages }: EndedTie): Promise<void> {
    try {
      this.deps.forgetPlace(tie.provider, tie.installationId, tie.place);
    } catch {
      this.log(tie, 'rules_not_ended');
    }
    const port = this.ports.get(tie.provider);
    const threads = new Map(messages.filter(({ closing }) => closing === null).map((message) => [message.thread, message]));
    if (port === undefined || !(await port.enabled().catch(() => false))) return;
    for (const message of threads.values()) {
      await this.send(port, { tie, message }, { what: 'disconnected', text: tieText('disconnected', port.name.place) })
        .then(() => this.log(message, 'disconnected'), () => this.log(message, 'disconnected_not_posted'));
    }
  }

  /**
   * Posts an answer again, as a new message of the place itself. `text` is safe to post. Each call has a key of
   * its own, because Google and the Worker drop a second post with the same one.
   */
  async resend(tie: ChatTie, text: string): Promise<Resent> {
    const port = this.ports.get(tie.provider);
    if (port === undefined) return 'offline';
    if (!(await port.enabled().catch(() => false))) return 'off';
    if (port.resting()) return 'offline';
    const to = { installationId: tie.installationId, place: tie.place, thread: null, messageId: randomUUID() };
    const hint = await this.hintFor(port, tie.id);
    const result = await withNetworkLane('pulse', () => port.post(to, { what: 'answer', markdown: text + hint })).then(
      (): Resent => 'posted',
      (error: unknown): Resent => (port.notReached(error) ? 'offline' : port.isTransient(error) ? 'unsure' : 'refused'),
    );
    // An admin brought the answer, so nobody asks the conversation for it.
    if (result === 'posted') await this.deps.ties.answeredByHand(tie.id, null);
    if (hint !== '' && result === 'posted') await this.deps.ties.hinted(tie.id);
    this.log(tie, `resend_${result}`);
    return result;
  }

  // ---- one pass ----

  private async work(): Promise<void> {
    this.unreached = new Set();
    this.enabled = new Map();
    const jobs = await this.deps.ties.messages();
    this.forget(jobs);
    for (const [provider, port] of this.ports) this.enabled.set(provider, await port.enabled().catch(() => false));
    const noticed = await this.deliverNotices(jobs);
    const queues = new Map<string, Job[]>();
    for (const job of jobs) {
      const key = this.queueOf(job);
      queues.set(key, [...(queues.get(key) ?? []), job]);
    }
    await Promise.all([...queues].map(([name, queue]) => this.workOn(queue, noticed.has(name))));
  }

  private queueOf({ tie, message }: Job): string {
    const resolved = this.deps.doors.resolve(tie.conversation);
    return resolved.kind === 'ok' ? resolved.conversation.name : (message.conversation ?? tie.conversation);
  }

  /**
   * Hands one waiting notice to each conversation that is free and has no message of a place on its way (PAN-8465).
   * Gives the conversations that have one, whose next message waits behind it. A notice is taken before it is handed on,
   * so it never arrives twice.
   */
  private async deliverNotices(jobs: readonly Job[]): Promise<ReadonlySet<string>> {
    const { ties, doors, now } = this.deps;
    const noticed = new Set<string>();
    for (const notice of await ties.notices()) {
      try {
        const resolved = doors.resolve(notice.conversation);
        const conversation = resolved.kind === 'ok' ? resolved.conversation : null;
        if (conversation === null || doors.stoppedOnPurpose(conversation.name) || now() - notice.at >= TIE_GIVE_UP_MS) {
          await ties.dropNotice(notice.id);
          continue;
        }
        const { name } = conversation;
        if (noticed.has(name)) continue;
        noticed.add(name);
        if (jobs.some(({ message }) => message.conversation === name && (message.state === 'sending' || message.state === 'sent'))) continue;
        if (await this.isHindered(conversation)) continue;
        await ties.dropNotice(notice.id);
        if (!(await doors.alive(conversation))) {
          const { status } = await doors.resume(name).catch(() => ({ status: 0 }));
          if (status < 200 || status >= 300) {
            if (notice.attempts + 1 < TIE_MAX_ATTEMPTS) await ties.keepNotice({ ...notice, attempts: notice.attempts + 1 });
            continue;
          }
          // A resumed session can come up with a menu, which holds the notice up.
          if (await doors.menuOpen(conversation).catch(() => true)) {
            await ties.keepNotice(notice);
            continue;
          }
        }
        const answer = await doors.deliver(name, notice.text).catch(() => null);
        const status = answer?.status ?? 0;
        const isBack = status === 409 || (status >= 500 && knownNotTyped(answer?.body));
        if (isBack && notice.attempts + 1 < TIE_MAX_ATTEMPTS) await ties.keepNotice({ ...notice, attempts: notice.attempts + 1 });
      } catch {
        this.deps.log(`[chat-ties] ${notice.id} notice_failed`);
      }
    }
    return noticed;
  }

  private async workOn(queue: readonly Job[], behindNotice: boolean): Promise<void> {
    /** The messages behind this one wait. */
    let held = behindNotice;
    for (const job of queue) {
      if (this.stopped) return;
      try {
        held = (await this.step(job, held)) || held;
      } catch {
        this.log(job.message, 'step_failed');
        if (job.message.state !== 'answered') held = true;
      }
    }
  }

  /** True when the next message of the conversation must wait. */
  private async step(job: Job, held: boolean): Promise<boolean> {
    switch (job.message.state) {
      case 'waiting':
        // Switched off, or its provider is not there: it waits without holding up the others.
        return this.enabled.get(job.tie.provider) === true && this.deliver(job, held);
      case 'sending':
        return this.confirm(job);
      case 'sent':
        return this.follow(job);
      case 'owed':
        await this.awaitOwed(job);
        return false;
      case 'answered':
        await this.finish(job);
        return false;
    }
  }

  // ---- 1 and 2: the way in ----

  /** True while the message holds up the next one. */
  private async deliver(job: Job, held: boolean): Promise<boolean> {
    const { doors, now } = this.deps;
    const { message, tie } = job;
    await this.introduce(job);
    const resolved = doors.resolve(tie.conversation);
    if (resolved.kind !== 'ok') return this.close(job, 'gone');
    const { conversation } = resolved;
    if (doors.stoppedOnPurpose(conversation.name)) return this.close(job, 'stopped');
    const files = this.filesOf(job);
    if (held || (await this.isHindered(conversation))) {
      // A turn that never ends in the transcript, or a limit without a known end, would hold it for ever.
      if (now() - message.at >= TIE_GIVE_UP_MS) return this.close(job, 'gaveUp');
      return true;
    }
    if (files === null) return true;
    const { left } = files;
    // Without words there is still the quoted message (PAN-8019).
    if (message.files > 0 && files.kept.length === 0 && message.text.trim() === '' && message.quoted === undefined) return this.close(job, 'files', { left });

    // `left` is written now: after a restart in the delivery nobody else knows it.
    const sending = await this.deps.ties.change(message, { state: 'sending', conversation: conversation.name, sentAt: now(), ...(chatFileRefs(message).length > 0 ? { left } : {}) });
    if (sending === null) return false;
    const back = async (outcome: string): Promise<boolean> => {
      const attempts = sending.attempts + 1;
      this.log(sending, outcome);
      if (attempts >= TIE_MAX_ATTEMPTS) return this.close({ tie, message: sending }, 'lost');
      await this.deps.ties.change(sending, { state: 'waiting', conversation: null, sentAt: null, attempts });
      return true;
    };
    if (!(await doors.alive(conversation))) {
      const { status } = await doors.resume(conversation.name).catch(() => ({ status: 0 }));
      if (status < 200 || status >= 300) return back('not_resumed');
      // A resumed session can come up with a menu, which holds the message up.
      if (await doors.menuOpen(conversation).catch(() => true)) {
        await this.deps.ties.change(sending, { state: 'waiting', conversation: null, sentAt: null });
        return true;
      }
    }
    const copies = await this.deps.fileDoors.toConversation(this.deps.files, fileKeyOf(tie, message), files, conversation.name);
    const hasTools = await doors.canAttach(conversation);
    const noFiles = this.deps.answerFiles.refusal(message, tie) ?? (hasTools ? null : 'You cannot send files with this answer.');
    const looked = { answer: this.deps.looksFirst(message.entryId), later: this.deps.showFirst() };
    const text = tiedMessage(this.ports.get(tie.provider)!.name, tie, { ...message, files: copies.set.kept.map(({ name }) => name), noFiles, canPrepare: hasTools, looked, mayStartWork: this.mayStartWork(tie, message) }) + copies.below;
    const answer = await doors.deliver(conversation.name, text).catch(() => null);
    const status = answer?.status ?? 0;
    if (status >= 200 && status < 300) {
      const passed = afterDoor(copies.set, answer?.body);
      await this.sent({ tie, message: sending }, passed.left);
      if (message.entryId !== undefined && chatFileRefs(message).length > 0 && !noteFiles(message.entryId, passed)) this.log(sending, 'files_not_noted');
      return true;
    }
    const isBack = status === 409 || (status >= 500 && knownNotTyped(answer?.body));
    if (isBack || (status >= 400 && status < 500)) await copies.undo();
    if (isBack) return back('not_delivered');
    if (status >= 400 && status < 500) return this.close({ tie, message: sending }, 'lost');
    this.log(sending, 'delivery_unknown');
    return true;
  }

  /** What cannot be read counts as no. */
  private mayStartWork(tie: ChatTie, { writer }: TiedMessage): boolean {
    try {
      return !writer.owner && this.deps.mayStartWork(tie.id, writer.id);
    } catch {
      this.log(tie, 'work_not_read');
      return false;
    }
  }

  /** The files of the message; null while they are loaded. The runner is woken when they are there. */
  private filesOf({ message, tie }: Job): ChatFileSet | null {
    const refs = chatFileRefs(message);
    if (refs.length === 0) return message.left === undefined ? NO_CHAT_FILES : { kept: [], left: message.left };
    const { files } = this.deps;
    const key = fileKeyOf(tie, message);
    const known = files.view(key);
    if (known !== null) return known;
    const port = this.ports.get(tie.provider);
    void files.load(key, refs, async (ref) => (await port?.loadFile?.(tie, ref)) ?? { why: 'not_loaded' }).then(() => this.wake());
    return null;
  }

  /** The conversation cannot take a message now. One whose session ended can, because it is resumed. */
  private async isHindered(conversation: TieConversation): Promise<boolean> {
    const { doors } = this.deps;
    try {
      if ((await doors.usageLimit(conversation)) === 'now') return true;
      if (!(await doors.alive(conversation))) return false;
      if ((await doors.pendingAsks(conversation.name)) > 0 || (await doors.menuOpen(conversation))) return true;
      const activity = await doors.activity(conversation.name);
      if (activity.kind === 'missing') return true;
      return activity.kind === 'read' && (activity.isWorking || !activity.turnEnded);
    } catch {
      return true;
    }
  }

  /** `left` counts only for files that were named: a message whose files were only counted keeps none. */
  private async sent({ tie, message }: Job, left = message.left): Promise<void> {
    const sent = await this.deps.ties.change(message, { state: 'sent', text: '', ...(message.left === undefined || left === undefined ? {} : { left }) });
    if (sent === null) return;
    this.log(sent, 'sent');
    const { provider, installationId } = tie;
    this.deps.reactions.startsWhen({ provider, installationId, eventId: sent.eventId }, { kind: 'message', to: 'conversation', name: sent.conversation!, marker: sent.id });
    await this.notes({ tie, message: sent });
  }

  /** The files that were not passed on with the message. False while the line has to be tried again. */
  private async notes(job: Job): Promise<boolean> {
    return leftLineOf(job.message) === null || this.tell(job, 'files');
  }

  // ---- 3: a delivery of unknown result ----

  /** True while the message holds up the next one. */
  private async confirm(job: Job): Promise<boolean> {
    const { doors, now } = this.deps;
    const { message } = job;
    const age = now() - message.sentAt!;
    const activity = await doors.activity(message.conversation!).catch(() => null);
    const last = activity?.kind === 'read' ? activity.lastMessageId : null;
    // The whole transcript is read for a marker that is not there, so only when something was written.
    if (age < TIE_CONFIRM_MS && this.unseen.has(message.id) && this.unseen.get(message.id) === last) return true;
    const answer = await doors.answerTo(message.conversation!, message.id).catch(() => null);
    if (answer !== null && answer.kind !== 'unseen') {
      await this.sent(job);
      return true;
    }
    if (answer !== null) this.unseen.set(message.id, last);
    if (age < (answer === null && activity?.kind !== 'missing' ? TIE_GIVE_UP_MS : TIE_CONFIRM_MS)) return true;
    await this.close(job, 'unconfirmed');
    return false;
  }

  // ---- 4: the answer ----

  /** True while the message holds up the next one. */
  private async follow(job: Job): Promise<boolean> {
    const { message } = job;
    if (!(await this.notes(job))) this.log(message, 'line_waits');
    const age = this.deps.now() - message.sentAt!;
    // Looks for the marker a second time.
    if (age >= TIE_CONFIRM_MS && this.unseen.delete(message.id)) this.quiet.delete(message.id);
    const turn = await this.turnOf(message);
    if (turn !== 'pending' && turn !== 'unread') await this.clearOperator(job);
    if (turn === 'cut') {
      await this.close(job, 'interrupted');
      return false;
    }
    if (turn === 'over' || turn === 'last') {
      const answer = await this.deps.doors.answerTo(message.conversation!, message.id).catch(() => null);
      if (answer === null) this.quiet.delete(message.id);
      else if (await this.end(job, answer, turn)) return false;
    }
    if (age >= TIE_GIVE_UP_MS) {
      await this.close(job, 'gaveUp');
      return false;
    }
    return true;
  }

  /** `over`, `last` and `cut` once for each end that two passes in a row have seen. */
  private async turnOf({ id, conversation: name }: TiedMessage): Promise<Turn> {
    const { doors } = this.deps;
    try {
      const conversation = doors.conversation(name!);
      // After `/clear` the session belongs to the next conversation.
      const isCurrent = conversation !== null && conversation.clearedToConvId === null;
      const alive = isCurrent && (await doors.alive(conversation));
      if (isCurrent && (await doors.pendingAsks(name!)) > 0) {
        this.quiet.delete(id);
        return 'pending';
      }
      const activity = await doors.activity(name!);
      const ended = activity.kind === 'read' && activity.turnEnded && !activity.isWorking;
      if (!ended && alive) {
        this.quiet.delete(id);
        return 'open';
      }
      const mark = `${alive}:${ended ? activity.lastMessageId : 'cut'}`;
      const before = this.quiet.get(id);
      const passes = before?.mark === mark ? before.passes + 1 : 1;
      if (passes === QUIET_PASSES && this.atQuestion.get(id) === mark) {
        if (await doors.openQuestion(name!)) return 'pending';
        // Closed or answered since. The transcript gets one more pass to show an answer.
        this.atQuestion.delete(id);
        return 'open';
      }
      if (passes === QUIET_PASSES && conversation !== null) {
        // The turn ended with the notice of a usage limit, which is no answer.
        const limit = await doors.usageLimit(conversation);
        if (limit !== null) return limit === 'now' ? 'open' : 'cut';
      }
      this.quiet.set(id, { mark, passes });
      if (passes !== QUIET_PASSES) return 'open';
      if (!ended) return 'cut';
      return alive ? 'over' : 'last';
    } catch {
      this.quiet.delete(id);
      return 'unread';
    }
  }

  /** False when the end that was seen is the one of an earlier turn, or when the turn waits for the operator. */
  private async end(job: Job, answer: TieAnswer, turn: 'over' | 'last'): Promise<boolean> {
    switch (answer.kind) {
      case 'answer': {
        const answered = await this.deps.ties.change(job.message, { state: 'answered', answer: answer.text });
        if (answered !== null) await this.finish({ tie: job.tie, message: answered });
        return true;
      }
      case 'mixed':
        // Kept or noted first: after a restart in between, the gate knows it by the message's id and keeps it once.
        if (!this.deps.looksFirst(job.message.entryId)) await this.askToSend(job);
        else if (await this.holdMixed(job, answer.text)) {
          await this.deps.ties.remove(job.message.id);
          this.log(job.message, 'answer_waits');
        } else await this.closeUnanswered(job, 'mixed');
        return true;
      case 'interrupted':
        await this.close(job, 'interrupted');
        return true;
      case 'asked':
        // The next pass sees this end again, and then looks only at the question.
        this.quiet.set(job.message.id, { ...this.quiet.get(job.message.id)!, passes: QUIET_PASSES - 1 });
        if (await this.deps.doors.openQuestion(job.message.conversation!)) {
          this.atQuestion.set(job.message.id, this.quiet.get(job.message.id)!.mark);
          return false;
        }
        return this.end(job, { kind: 'none' }, turn);
      case 'none':
        if ((await this.deps.answerFiles.take(job.tie, job.message)) !== null) return this.end(job, { kind: 'answer', text: ONLY_FILES }, turn);
        await this.closeUnanswered(job, 'noAnswer');
        return true;
      case 'unseen':
        if (turn === 'over' && this.deps.now() - job.message.sentAt! < TIE_CONFIRM_MS) {
          this.unseen.set(job.message.id, null);
          return false;
        }
        await this.close(job, turn === 'over' ? 'lost' : 'interrupted');
        return true;
    }
  }

  /**
   * Asks the conversation to send its answer itself, which only one with the chat tools can (PAN-8465). The place
   * hears nothing of that: the message is `owed` until the answer is there (PAN-8503).
   */
  private async askToSend(job: Job): Promise<void> {
    const { message, tie } = job;
    const port = this.ports.get(tie.provider);
    const conversation = this.deps.doors.conversation(message.conversation!);
    if (port === undefined || conversation === null || !(await this.deps.doors.canAttach(conversation))) return this.closeUnanswered(job, 'mixed');
    // Noted first: after a restart in between, the same words wait once.
    await this.deps.ties.notify(conversation.name, mixedNotice(port.name, tie.placeLabel, message.id, message.thread !== null), message.id);
    await this.deps.answerFiles.drop(tie, message);
    const owed = await this.deps.ties.change(message, { state: 'owed' });
    if (owed === null) return;
    // It already brought something to this thread, so nothing is missing there.
    if (owed.sentByHand) await this.deps.ties.remove(owed.id);
    this.log(owed, owed.sentByHand ? 'answered_by_hand' : 'answer_asked');
  }

  /** Reminds the conversation once of an answer that it was asked for, and ends the message when none comes. */
  private async awaitOwed(job: Job): Promise<void> {
    const { doors, ties, now } = this.deps;
    const { message, tie } = job;
    if (now() - message.sentAt! >= TIE_GIVE_UP_MS) return this.closeOwed(job);
    const resolved = doors.resolve(message.conversation!);
    // Nobody can be reminded.
    if (resolved.kind !== 'ok' || doors.stoppedOnPurpose(resolved.conversation.name)) return this.closeOwed(job);
    const { conversation } = resolved;
    const port = this.ports.get(tie.provider);
    const alive = await doors.alive(conversation).catch(() => null);
    // The time counts only while the conversation has the request and could act on it.
    const isAway = port === undefined || alive === null || (await ties.notices()).some(({ about }) => about === message.id);
    if (isAway || (await this.isHindered(conversation))) {
      this.owedSince.delete(message.id);
      return;
    }
    const since = this.owedSince.get(message.id) ?? now();
    this.owedSince.set(message.id, since);
    if (now() - since < (alive ? TIE_OWED_MS : TIE_OWED_ENDED_MS)) return;
    this.owedSince.delete(message.id);
    if (message.reminded) return this.closeOwed(job);
    await ties.notify(conversation.name, mixedReminder(port.name, tie.placeLabel, message.id, message.thread !== null), message.id);
    await ties.change(message, { reminded: true });
    this.log(message, 'answer_reminded');
  }

  private async closeOwed(job: Job): Promise<void> {
    await this.deps.ties.dropNoticesAbout(job.message.id);
    await this.close(job, 'noAnswer');
  }

  /** Ends a turn without an answer. Nothing is missing where the conversation brought a message to the thread itself. */
  private async closeUnanswered(job: Job, line: 'mixed' | 'noAnswer'): Promise<void> {
    const current = (await this.deps.ties.messages()).find(({ message }) => message.id === job.message.id)?.message;
    if (current?.sentByHand !== true) {
      await this.close(job, line);
      return;
    }
    await this.deps.answerFiles.drop(job.tie, job.message);
    await this.deps.ties.remove(job.message.id);
    this.log(job.message, 'answered_by_hand');
  }

  /** Offers the owner the whole post, as it would stand in the place. */
  private async holdMixed({ message, tie }: Job, said: string | undefined): Promise<boolean> {
    const port = this.ports.get(tie.provider);
    if (port === undefined) return false;
    const files = await this.deps.answerFiles.take(tie, message);
    const answer = said ?? (files === null ? undefined : ONLY_FILES);
    if (answer === undefined) return false;
    const hint = await this.hintFor(port, tie.id);
    const raw = this.endText(port, message, withNotAttached(answer, files?.left ?? []));
    // The gate posts that the answer waits, and the first line of a tie stands above it.
    await this.introduce({ message, tie });
    const isHeld = this.keep({ message, tie }, port.safeAnswer(raw) + hint, { mixed: true, ...factsToKeep(tie, message, files, raw) });
    if (isHeld && hint !== '') await this.deps.ties.hinted(tie.id);
    return isHeld;
  }

  private keep({ message, tie }: Job, text: string, why: KeptAnswer): boolean {
    if (message.entryId !== undefined) return this.deps.keepAnswer({ entryId: message.entryId }, message.id, text, why);
    const payload = lookCommand(message, tie);
    if (payload === null) return false;
    const { id, name } = message.writer;
    return this.deps.keepAnswer({
      door: tie.provider,
      payload,
      writer: { id, name: name === id ? null : name },
      place: { key: tie.place, label: tie.placeLabel },
      threadKey: `${tie.installationId}|${tie.place}|${message.thread}`,
      conversation: message.conversation!,
    }, message.id, text, why);
  }

  // ---- 5: posts ----

  /** The message ends with this line and holds up nothing any more. */
  private async close({ tie, message }: Job, line: TieLine, more: { readonly left?: readonly LeftChatFile[] } = {}): Promise<false> {
    this.log(message, line.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
    await this.deps.answerFiles.drop(tie, message);
    const closed = await this.deps.ties.change(message, { state: 'answered', text: '', closing: line, ...more });
    if (closed !== null) await this.finish({ tie, message: closed });
    return false;
  }

  private async finish(job: Job): Promise<void> {
    const { message, tie } = job;
    const port = this.ports.get(tie.provider);
    if (port === undefined) return;
    if (message.answer !== null && !(await this.notes(job))) return;
    if (!(await this.introduce(job))) return;
    const { answer, asked } = message;
    const files = answer === null ? null : await this.deps.answerFiles.take(tie, message);
    const hint = answer === null ? '' : await this.hintFor(port, tie.id);
    const raw = (end: string): string => this.endText(port, message, withNotAttached(end, files?.left ?? []));
    const markdown = (end: string): string => port.safeAnswer(raw(end)) + hint;
    const isKept = answer !== null && files !== null && this.keep(job, markdown(answer), factsToKeep(tie, message, files, raw(answer)));
    const post: ChatRelayPost =
      answer !== null ? { what: 'answer', markdown: markdown(withNotSent(answer, isKept ? [] : (files?.kept ?? []).map(({ name }) => name))) } : { what: message.closing!, text: port.safeAnswer(this.endText(port, message, lineText(message, message.closing!, port.name.place))) };
    // The gate knows the answer by the message's id, so a second look keeps it once.
    const isHeld = isKept || ('markdown' in post && message.entryId !== undefined && this.deps.holdAnswer([message.entryId], message.id, post.markdown));
    const over = isHeld || (await this.post(job, post, asked === undefined ? message.thread : null));
    if (!over) return;
    if (hint !== '' && over !== 'refused') await this.deps.ties.hinted(tie.id);
    if (files !== null && !isKept) await this.deps.answerFiles.drop(tie, message);
    await this.deps.ties.remove(message.id);
    this.log(message, isHeld ? 'answer_waits' : 'finished');
  }

  /**
   * The whole end of a message, which `safeAnswer` has to clean before it is posted: the line that names the question, that its quote was not passed on, then
   * the answer or closing line. The notice stands above, because Slack cuts a long text at its end. A message that
   * never arrived, or perhaps did not, needs none, and neither does one whose thread heard it before PAN-8023.
   */
  private endText(port: ChatTiePort, { asked, writer, quote, quoted, sentAt, told, closing }: TiedMessage, end: string): string {
    const question = asked === undefined ? null : questionLine(writer, asked, quoted);
    const missing = quote && sentAt !== null && closing !== 'lost' && closing !== 'unconfirmed' && !told.includes('quote') ? tieText('quote', port.name.place) : null;
    return [question, missing, end].filter((part) => part !== null).join('\n\n');
  }

  /** What ends an answer of the tie so that people know how to answer; empty when no such line is needed. */
  private async hintFor(port: ChatTiePort, tieId: string): Promise<string> {
    return port.answerHint !== undefined && (await this.deps.ties.needsHint(tieId)) ? `\n\n${port.answerHint}` : '';
  }

  /** Posts a line once. False while it has to be tried again. */
  private async tell(job: Job, line: TieLine): Promise<boolean> {
    const port = this.ports.get(job.tie.provider);
    const current = (await this.deps.ties.messages()).find(({ message }) => message.id === job.message.id)?.message;
    if (port === undefined || current === undefined) return false;
    if (current.told.includes(line)) return true;
    if (!(await this.introduce(job)) || !(await this.post(job, { what: line, text: lineText(current, line, port.name.place) }))) return false;
    await this.deps.ties.change(current, { told: [...current.told, line] });
    return true;
  }

  /** The conversation goes on, so a line from before PAN-8481 that it waits for its operator is over. */
  private async clearOperator(job: Job): Promise<void> {
    const port = this.ports.get(job.tie.provider);
    if (port === undefined || this.enabled.get(job.tie.provider) !== true || port.resting()) return;
    if ((await this.deps.status.shown(this.questionOf(job))) !== 'needsOperator') return;
    await withNetworkLane('pulse', () => this.deps.status.clear(this.questionOf(job), 'needsOperator', this.statusPost(port, job)));
  }

  private questionOf({ tie: { provider, installationId }, message: { eventId } }: Job): ChatQuestion {
    return { provider, installationId, eventId };
  }

  private statusPost(port: ChatTiePort, { tie: { installationId, place }, message: { id: messageId, eventId, thread } }: Job): ChatStatusPost {
    return port.statusPost({ installationId, place, thread, messageId, eventId });
  }

  /** The first line of a tie stands before every other one. */
  private async introduce(job: Job): Promise<boolean> {
    const port = this.ports.get(job.tie.provider);
    const tie = (await this.deps.ties.all()).find(({ id }) => id === job.tie.id);
    if (port === undefined || tie === undefined) return false;
    if (tie.introduced) return true;
    if (!(await this.post(job, { what: 'intro', text: tieText('intro', port.name.place) }))) return false;
    await this.deps.ties.introduced(tie.id);
    return true;
  }

  /** True when the post was made, `refused` when it never will be, false while it has to be tried again. */
  private post(job: Job, post: ChatRelayPost, thread = job.message.thread): Promise<boolean | 'refused'> {
    return this.attempt(job, post.what, (port) => this.send(port, job, post, thread));
  }

  /** One try of a post, with the checks before it and the count of its failures. */
  private async attempt({ message, tie }: Job, what: string, send: (port: ChatTiePort) => Promise<void>): Promise<boolean | 'refused'> {
    const { provider } = tie;
    const port = this.ports.get(provider);
    if (port === undefined || this.enabled.get(provider) !== true || this.unreached.has(provider) || port.resting()) return false;
    // The tie may have ended since the pass began.
    if (this.stopped || !(await this.deps.ties.messages()).some((other) => other.message.id === message.id)) return false;
    const key = `${message.id}|${what}`;
    try {
      await send(port);
    } catch (error) {
      if (port.notReached(error)) {
        this.unreached.add(provider);
        return false;
      }
      const failures = (this.failures.get(key) ?? 0) + 1;
      if (port.isTransient(error) && failures < TIE_MAX_ATTEMPTS) {
        this.failures.set(key, failures);
        this.log(message, 'post_waits');
        return false;
      }
      this.log(message, 'post_refused');
      this.deps.refused(provider, message.conversation);
      this.failures.delete(key);
      return 'refused';
    }
    this.failures.delete(key);
    return true;
  }

  private send(port: ChatTiePort, { tie, message }: Job, post: ChatRelayPost, thread = message.thread): Promise<void> {
    const to = { installationId: tie.installationId, place: tie.place, thread, messageId: message.id };
    return withNetworkLane('pulse', () => port.post(to, post));
  }

  /** Drops what is remembered of messages that are gone. */
  private forget(jobs: readonly Job[]): void {
    const ids = new Set(jobs.map(({ message }) => message.id));
    for (const memory of [this.failures, this.quiet, this.atQuestion, this.unseen, this.owedSince]) {
      for (const key of memory.keys()) if (!ids.has(key.split('|')[0]!)) memory.delete(key);
    }
  }

  private log({ id }: { readonly id: string }, outcome: string): void {
    this.deps.log(`[chat-ties] ${id} ${outcome}`);
  }
}

/** Starts the runner of this process; the providers register with it. */
export function startChatTies({ installs }: { readonly installs: Pick<IntegrationInstalls, 'get'> }): ChatTieRunner {
  const doors = defaultTieDoors();
  const ties = new ChatTies({ store: new ChatTieStore(), installs, files: chatFiles, queued: () => runner.wake(), now: Date.now, newId: randomUUID });
  approvalGate.tellConversations((conversation, text) => {
    void ties.notify(conversation, text).catch(() => console.warn('[chat-ties] notice_not_kept'));
  });
  approvalGate.readTiedPlaces(ties);
  const runner: ChatTieRunner = new ChatTieRunner({
    ties,
    doors,
    files: chatFiles,
    fileDoors: chatFileDoors(),
    answerFiles: new AnswerFiles({ ties, files: chatFiles, folders: foldersOfConversation, placeRefuses: approvalGate.refusesFiles }),
    status: chatStatusLines,
    reactions: chatReactions,
    now: Date.now,
    log: (line) => console.info(line),
    holdAnswer: approvalGate.holdAnswer,
    keepAnswer: approvalGate.keepAnswer,
    keepPrepared: approvalGate.keepPrepared,
    sendPrepared: approvalGate.sendPrepared,
    looksFirst: approvalGate.looksFirst,
    showFirst: approvalGate.showFirst,
    mayStartWork: approvalGate.mayStartWork,
    forgetPlace: approvalGate.forgetPlace,
    refused(provider, name) {
      const conversation = name === null ? null : doors.conversation(name);
      emitActivityEntry({
        source: 'dashboard',
        level: 'warn',
        audience: 'feed',
        message: `${provider === 'slack' ? 'Slack' : 'Google Chat'} refused a post for a connected conversation. Open the conversation to see what it said.`,
        ...(conversation === null ? {} : { link: `/conv/${conversation.id}` }),
      });
    },
  });
  return runner;
}

let current: ChatTieRunner | null = null;

export function setChatTies(runner: ChatTieRunner | null): void {
  current = runner;
}

/** The ties of this machine; null while it is not signed in to overdeck.ai, and in a peer dashboard. */
export function currentChatTies(): ChatTieRunner | null {
  return current;
}
