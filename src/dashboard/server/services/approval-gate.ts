/**
 * The gate in front of every door (PAN-7881): what somebody other than the owner writes waits here
 * until the owner approves it. No model reads it before that, not even one that makes a title.
 *
 * A door is a place that hands words from a service to an agent or a conversation. It registers a
 * `GateDoor` and asks `admit` before it runs anything. `admit` answers with a `Passed`, or keeps the
 * message and says that it waits. Only this module can make a `Passed`, and the doors' run functions
 * take one, so code that skips the gate does not compile.
 *
 * Who the owner is, is decided by id and never by name. When the service does not say it, or it could
 * not be read, everybody waits, the owner too.
 *
 * Deciding: only a person's own credential reads or decides (`isPersonCredential`). An agent token is
 * refused even when it holds `approve`, and so is the internal token, which every unisolated agent on
 * this machine can read. There is no CLI verb and no MCP tool for any of this.
 *
 * An approval claims the entry first, so of two only one counts. Then the door says whether the writer
 * is still on the list and what the message is now: a deleted one ends as withdrawn, a changed one
 * waits again with its new text and a higher revision. Only then does the door run it. What fails
 * waits again with the reason. A dashboard that stops during a delivery leaves the entry in `sending`;
 * after 3 minutes any dashboard opens it again and says that the message may have arrived.
 *
 * "Show me the answer first" is remembered on the approved message. The relay offers every answer to
 * `holdAnswer` before it posts it, and a held one is an entry of its own with the text that would go out.
 * `keepAnswer` keeps an answer of a tied conversation without that wish, because something else spoke in its turn
 * (PAN-8023) or because it has files (PAN-8250). It can answer the owner's own message, which has no entry.
 * `keepPrepared` keeps a message that a conversation prepared by itself (PAN-8348). All three are in
 * `approval-kept-answers.ts`. Whatever becomes of a prepared message that is not sent, its place never hears of it.
 *
 * `approval-answer-files.ts` sends the files of an answer, and the text after them.
 *
 * The files of a message (PAN-7891) are loaded as soon as its entry is stored, and nobody waits for that: the
 * intake takes one event at a time. Until they are there the entry cannot be approved, because the owner approves
 * the bytes that the card shows. A yes sends them with `withFiles`, which an older page does not know. So a yes
 * without it is refused once with a text that such a page shows (PAN-7966), and a second one from the same sign-in
 * within 10 minutes sends the text alone. A file that goes out as a download link (PAN-8329) needs a yes with
 * `linksShown`, because an older page says that it goes out as text. What ends an entry deletes the files; after a yes, whoever delivers the
 * message does.
 *
 * The gate remembers which tracker comment a message came from, also of one it refused for lack of room
 * (PAN-7937), so the prompts can hold back what the owner did not approve (`foreign-comments.ts`).
 *
 * How far a message is, is one line in a service that can change it (`GateDoor.status`, PAN-8249): it waits, it
 * counts down, it was approved or went on by itself. A repeated message is the same question there, so its line stays
 * as it is. Every other text is a post of its own.
 *
 * Messages of Overdeck do not wait (PAN-8465, `approval-at-once.ts`). They go out at once, unless the owner chose to see
 * them first, or asked to see one answer. Messages of other people wait as before.
 *
 * A message of a person the owner chose goes on by itself after a countdown (PAN-8246, `approval-countdown.ts`).
 * `deliver` sends it as after a press, and only `tick` of this module can ask for that. Nobody may have read it, so
 * the writer, the agent and the history never hear that the owner approved it. A message of Overdeck for a chosen
 * person goes out in the same way (PAN-8410, `approval-outgoing.ts`), after a last look at its place and its files.
 *
 * The log carries ids and outcomes only, never a text or a name. The timer (`approval-gate-boot.ts`)
 * ends what waited 7 days and deletes what ended 30 days ago.
 */
import { randomBytes } from 'node:crypto';

import {
  type ChatFileRef,
  chatFileWhyText,
  type MessageService,
  type MessageTarget,
  TO_APPROVE_REASON_MAX,
  TO_APPROVE_TEXT_MAX,
  type ToApproveAttachments,
  type ToApproveDecided,
  type ToApproveEntry,
  type ToApproveFeed,
  type ToApproveTarget,
} from '@overdeck/contracts';

import {
  claimForeignMessage,
  countLiveForeignMessages,
  deleteForeignMessagePerson,
  deleteForeignMessageRecipient,
  deleteForeignMessagesEndedBefore,
  endForeignMessage,
  type ForeignCommentRef,
  type ForeignMessageContext,
  type ForeignMessagePerson,
  type ForeignMessageRecipient,
  type ForeignMessageRecord,
  getForeignMessage,
  getForeignMessageByEvent,
  getForeignMessageSetting,
  holdForeignMessage,
  insertForeignMessageWhile,
  keepForeignComments,
  listEndedForeignMessages,
  listForeignMessagePeople,
  listForeignMessageRecipients,
  purgeForeignMessage,
  listForeignMessagesWaitingSince,
  listLiveForeignMessages,
  putForeignMessagePerson,
  releaseForeignMessage,
  reopenForeignMessage,
  reopenInterruptedForeignMessages,
  repeatForeignMessage,
  replaceForeignMessageText,
  setForeignMessageAnswerFirst,
  setForeignMessageFiles,
  setForeignMessagePersonSeconds,
  setForeignMessageRecipientSeconds,
  setForeignMessageSetting,
} from '../../../lib/overdeck/foreign-message-records.js';
import { noteOperatorAnswer } from '../../../lib/push/operator-answers.js';
import { credentialKey, isPersonCredential } from '../person-credential.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { type AnswerFile, makeAnswerFileSender, type PostFilesHow } from './approval-answer-files.js';
import { makeAtOnce } from './approval-at-once.js';
import { COUNTDOWN_TEXT, isAutomaticPaused, makeApprovalCountdown, setAutomaticPaused } from './approval-countdown.js';
import { describeTarget, othersCanWrite } from './approval-gate-facts.js';
import { makeKeptAnswers } from './approval-kept-answers.js';
import { makeLastLook, type PlacePeople } from './approval-last-look.js';
import { automaticOf, forgetRecipients, isOutgoing, makeOutgoing, recipientsNow } from './approval-outgoing.js';
import { placePeople } from './approval-place-people.js';
import { BAD_PEOPLE, BAD_SECONDS, DECIDED, FILES_LOADING, filesNotShown, GOES_ON_ALREADY, GOES_OUT_AT_ONCE, isSeconds, LINKS_NOT_SHOWN, NO_ANSWER_TO_HOLD, NO_FILE, NO_PERSON, NOT_OWNER, NOTHING_TO_SEND, OLD_REVISION, refuse, serviceOff, UNKNOWN, type GateResult } from './approval-refusals.js';
import { saveShowOutgoingFirst, showsOutgoingFirst } from '../../../lib/integrations/outgoing-settings.js';
import { allLeft, type ChatFileLoader, chatFiles, type ChatFiles, type ChatFileSet } from './chat-files.js';

export const WAITING_PER_WRITER = 5;
export const WAITING_MAX = 200;
export const EXPIRES_AFTER_MS = 7 * 24 * 3_600_000;
export const KEPT_AFTER_END_MS = 30 * 24 * 3_600_000;
export const DECIDED_SHOWN = 20;
/** Longer than any delivery takes. */
export const DELIVERY_OVERDUE_MS = 3 * 60_000;
/** How long after a refused yes a second one sends the text without the files. */
export const TEXT_ONLY_YES_MS = 10 * 60_000;

const NOTICE_SEEN = 'notice_seen';
const answerFirstKey = (door: string, placeKey: string): string => `answer_first:${door}:${placeKey}`;

declare const passed: unique symbol;

/** Proof that the gate let a message through. Only this module makes one. */
export interface Passed {
  readonly [passed]: true;
  readonly by: 'owner' | 'approval' | 'no-model';
  readonly entryId?: string;
  /** A countdown let it through, and nobody may have read it. */
  readonly automatic?: true;
}

const pass = (by: Passed['by'], entryId?: string, automatic = false): Passed =>
  ({ by, ...(entryId === undefined ? {} : { entryId }), ...(automatic ? { automatic } : {}) }) as Passed;

/** The message as the owner, or a countdown of theirs, let it through. */
export interface ApprovedMessage {
  readonly text: string;
  /** Where it would have gone when it came. The door decides again. */
  readonly target: MessageTarget;
  /** The owner's choice, when the message named no project. */
  readonly projectKey: string | null;
  /** `automatic`: a countdown let the message through, and the owner may not have read it. */
  readonly writer: { readonly id: string; readonly name: string | null; readonly automatic?: true };
  /** The quoted message and the thread as they were when the message came. */
  readonly context: ForeignMessageContext;
  /** The owner let the files through too. Else every file is left out as `not_approved`. */
  readonly withFiles: boolean;
}

/**
 * `nothingStarted`: the message was taken and ran nothing, such as one for a closed issue; the writer reads
 * it. `reason`: it could not be handed on. Both are whole sentences.
 */
export type RunResult = { readonly ok: true; readonly nothingStarted?: string } | { readonly ok: false; readonly reason: string };

/** The states of the line that says how far a message is. `waits` and `countsDown` can follow each other. */
export type GateStatus = 'waits' | 'countsDown' | 'approved';

/** What one service gives the gate. `P` is plain data that survives a restart. */
export interface GateDoor<P> {
  readonly name: MessageService;
  /** The account that the id of the writer belongs to: a workspace, a site. The same id in another one is another person. */
  account(payload: P): string;
  /** Posts a fixed text where the writer wrote. */
  tell(payload: P, text: string): Promise<void>;
  /** Shows how far the message is, in one line that is changed in place. Absent: `tell` posts each text. */
  status?(payload: P, status: GateStatus, text: string): Promise<void>;
  /** Is the writer still on the list? Asked freshly; throws when the list cannot be read. */
  allowed(payload: P): Promise<boolean>;
  /** The same for anybody, whoever wrote the message (PAN-8410). Absent where no message goes out by itself. */
  allows?(payload: P, personId: string): Promise<boolean>;
  /** The message as it is now, in the form the owner read it. */
  current(payload: P): Promise<'same' | 'gone' | 'unknown' | { readonly text: string }>;
  /** Hands the message on. */
  run(payload: P, as: ApprovedMessage, passed: Passed): Promise<RunResult>;
  /** Posts a held answer. Absent where no answer of a model is posted. */
  postAnswer?(payload: P, text: string): Promise<void>;
  /** Posts the files of a held answer where `postAnswer` posts its text. Throws when one did not arrive. */
  postFiles?(payload: P, files: readonly AnswerFile[], how: PostFilesHow): Promise<void>;
  /** Whether a second try of a failed post cannot post it twice (PAN-8465). Absent: never. */
  mayRepeat?(error: unknown, what: 'text' | 'files'): boolean;
  /** The tracker comments that hold the words. Absent where the messages are in no tracker. */
  comments?(payload: P): readonly ForeignCommentRef[];
  /** The files of a message. Absent where the service brings only their number. */
  readonly files?: {
    /** The set in `chat-files.ts`, which the delivery uses too. */
    key(payload: P): string;
    refs(payload: P): readonly ChatFileRef[];
    load(payload: P, ref: ChatFileRef): ReturnType<ChatFileLoader>;
  };
}

/** What a door reads in a message, without a model. */
export interface WrittenMessage {
  /** No model reads this: "stop", and a word that Overdeck only answers with a fixed text. */
  readonly noModel?: boolean;
  /** Where the message would go. `projects` is not empty when the owner must pick one. */
  readonly target: MessageTarget;
  /** Where it was written; in a direct message, the person. */
  readonly place: { readonly key: string; readonly label: string };
  readonly threadKey: string;
  readonly text: string;
  /** Read only when the message waits. What cannot be read is left out. */
  context?(): Promise<Partial<Omit<ForeignMessageContext, 'ownerName'>>>;
}

/** What a door says of a message that no model reads. */
export const NO_MODEL: WrittenMessage = {
  noModel: true, target: { issueId: null, conversation: null, projectKey: null, projects: [] }, place: { key: '', label: '' }, threadKey: '', text: '',
};

export interface ForeignMessage {
  readonly door: MessageService;
  /** One event, one entry (`delegationKey`). */
  readonly eventKey: string;
  readonly payload: unknown;
  readonly writer: { readonly id: string; readonly name: string | null };
  /** `id` is null when the service does not say who the owner is, or it could not be read. */
  readonly owner: { readonly id: string | null; readonly name: string | null };
  /** Not asked for a message of the owner. */
  read(): Promise<WrittenMessage>;
  /** Whether the connection that brought it is still there. Absent: nobody asks. */
  holds?(): boolean;
}

/** What `forgetAccount` reads in a payload. The caller brings it, because a dashboard that receives nothing registers no door. */
export interface AccountFacts<P> {
  account(payload: P): string;
  /** The key of its files in `chat-files.ts`. */
  fileKey(payload: P): string;
}

export type Admission = Passed | { readonly waits: string } | { readonly refused: 'writer_limit' | 'list_full' | 'disconnected' };

export const isPassed = (admission: Admission): admission is Passed => 'by' in admission;

export type { GateResult };

export interface GateFile {
  readonly file: { readonly name: string; readonly type: string; readonly bytes: Buffer };
}

export interface ApprovalGateDeps {
  now(): number;
  newId(): string;
  describeTarget(target: MessageTarget): ToApproveTarget;
  othersCanWrite(): Promise<boolean>;
  readonly files: Pick<ChatFiles, 'load' | 'view' | 'read' | 'forget'>;
  /** Who is in a channel or space, for the last look before a message of Overdeck goes out by itself. */
  readonly people: PlacePeople;
  /** The owner chose to see messages of Overdeck before they go out (PAN-8465). Asked freshly each time. */
  showFirst(): boolean;
  saveShowFirst(showFirst: boolean): Promise<void>;
  log(line: string): void;
}

/** What the writer reads. The texts name the owner, and never say that a message was edited. */
export const WRITER_TEXT = {
  waits: (owner: string) => `Your message waits for ${owner}'s approval. No model has read it.`,
  approved: (owner: string) => `${sentence(owner)} approved your message. Overdeck works on it now.`,
  declined: (owner: string, reason: string | null) => `${sentence(owner)} declined your message.${reason === null ? '' : ` They wrote: "${reason}"`}`,
  /** A countdown ended, and the owner decided nothing about this message. */
  mayNotWrite: (owner: string) => `Your message was not passed on, because you may not write to ${owner}'s Overdeck any more.`,
  tooMany: (owner: string) => `You have ${WAITING_PER_WRITER} messages waiting for ${owner}. Wait until they have answered one.`,
  listFull: (owner: string) => `Too many messages wait for ${owner}, so yours was not kept. Send it again later.`,
  expired: (owner: string) => `${sentence(owner)} did not answer within 7 days, so nothing ran. Send it again if you still need it.`,
  answerWaits: (owner: string) => `The answer waits for ${owner}.`,
  answerFilesWait: (owner: string) => `The answer has files, so it waits for ${owner}.`,
  answerKept: (owner: string) => `${sentence(owner)} does not share an answer.`,
  answerNotSent: 'This answer could not be posted. The conversation was told why.',
} as const;

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const ownerNameOf = (name: string | null): string => name ?? 'the owner';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** How an entry goes on. `by` is the sign-in that pressed, or the deadline of the countdown that ended. */
interface Delivery {
  readonly text?: string;
  readonly projectKey: string | null;
  readonly answerFirst?: boolean;
  readonly withFiles: boolean;
  /** The card said how the files with a `link` go out. */
  readonly linksShown?: boolean;
  /** Only for an answer, and only by a press. */
  readonly withoutFiles?: boolean;
  readonly by: { readonly press: string | null } | { readonly automaticAtMs: number };
}

export function makeApprovalGate(deps: ApprovalGateDeps) {
  const doors = new Map<MessageService, GateDoor<unknown>>();
  /** The entries this process is sending right now. */
  const sending = new Set<string>();
  const listeners = new Set<() => void>();
  const posts = new Set<Promise<void>>();
  /** By entry id. */
  const loading = new Map<string, Promise<void>>();
  /** By entry id: the last yes that was refused because it named no files. A restart forgets it, so it is refused again. */
  const refusedYes = new Map<string, { readonly mark: string; readonly at: number }>();

  const log = (id: string, outcome: string): void => deps.log(`[to-approve] ${id} ${outcome}`);
  const doorOf = (name: string): GateDoor<unknown> | null => doors.get(name as MessageService) ?? null;
  const announce = (): void => {
    for (const listener of listeners) listener();
  };
  const accountOf = ({ door, payload }: Pick<ForeignMessageRecord, 'door' | 'payload'>): string | null => doorOf(door)?.account(payload) ?? null;

  const answerFileSender = makeAnswerFileSender({ files: deps.files, now: deps.now, log });
  const lastLook = makeLastLook({ people: deps.people, files: deps.files });
  /** Hands words of Overdeck to a conversation; set by whoever runs the connected chats. */
  let notify: (conversation: string, text: string) => void = () => undefined;

  const atOnce = makeAtOnce({
    now: deps.now,
    log,
    door: doorOf,
    sending,
    async filesLoaded(record) {
      loadFiles(record);
      await loading.get(record.id);
    },
    forgetFiles: (record) => forgetFiles(record),
    lastLook,
    sender: answerFileSender,
    notify: (conversation, text) => notify(conversation, text),
    tellNotSent: ({ id, door, payload }) => tell(id, door, payload, WRITER_TEXT.answerNotSent),
  });

  /** A send that nobody waits for, but `idle` does. */
  function inBackground(id: string, work: Promise<void>): void {
    const run = work.catch(() => log(id, 'not_sent'));
    posts.add(run);
    void run.finally(() => posts.delete(run));
  }

  const outgoing = makeOutgoing({
    now: deps.now,
    newId: deps.newId,
    log,
    door: doorOf,
    showFirst: deps.showFirst,
    files: deps.files,
    lastLook,
    tellWaits: ({ id, door, payload, context }) => tell(id, door, payload, WRITER_TEXT.answerFilesWait(ownerNameOf(context.ownerName))),
  });

  const countdown = makeApprovalCountdown({
    now: deps.now,
    account: accountOf,
    filesReady(record) {
      const files = filesOf(record);
      return files === null || deps.files.view(files.key) !== null;
    },
    outgoing: outgoing.countdown,
    async deliver(record, automaticAtMs) {
      if (record.kind === 'answer') {
        const trouble = await outgoing.trouble(record);
        if (trouble !== null) return trouble;
        // It slept while it looked: the next pass decides first.
        if (countdown.isAway()) return null;
      }
      const { status, body } = await deliver(record, { projectKey: null, withFiles: filesOf(record) !== null, by: { automaticAtMs } });
      return status === 200 || !('error' in body) ? null : String(body['error']);
    },
    tell: (record, text, status) => tell(record.id, record.door, record.payload, text, status),
    announce,
    log,
  });

  /** The countdowns come first, so nobody hears of a list that is about to change. */
  const changed = (): void => {
    try {
      countdown.pass();
    } catch {
      // The caller has done its work already, and the next tick looks again.
      deps.log('[to-approve] countdowns_not_read');
    }
    announce();
  };

  /** Posts to the writer, or changes the line of `status`. Nobody waits for it, and a failure changes nothing. */
  function tell(id: string, door: string, payload: unknown, text: string, status?: GateStatus): void {
    const target = doorOf(door);
    if (target === null) return log(id, 'writer_not_told');
    const post = (async () => (status !== undefined && target.status !== undefined ? target.status(payload, status, text) : target.tell(payload, text)))().catch(() => log(id, 'writer_not_told'));
    posts.add(post);
    void post.finally(() => posts.delete(post));
  }

  /** The files of the message behind an entry, or of a held answer; null when it has none. */
  function filesOf(record: Pick<ForeignMessageRecord, 'kind' | 'door' | 'payload' | 'context'>): { readonly key: string; readonly refs: readonly ChatFileRef[]; load(ref: ChatFileRef): ReturnType<ChatFileLoader> } | null {
    const { answerFiles } = record.context;
    if (answerFiles !== undefined) {
      // They were copied when the conversation named them. What is not on the disk any more cannot be loaded again.
      const refs = answerFiles.names.map((name): ChatFileRef => ({ name, type: null, size: null, ref: null }));
      return { key: answerFiles.key, refs, load: async () => ({ why: 'not_loaded' }) };
    }
    const files = record.kind === 'message' ? doorOf(record.door)?.files : undefined;
    const refs = files?.refs(record.payload) ?? [];
    return files === undefined || refs.length === 0 ? null : { key: files.key(record.payload), refs, load: (ref) => files.load(record.payload, ref) };
  }

  /** Loads the files that are not there yet. Nobody waits for it, and the list changes when it ends. */
  function loadFiles(record: Pick<ForeignMessageRecord, 'id' | 'kind' | 'door' | 'payload' | 'context'>): void {
    const files = filesOf(record);
    if (files === null || loading.has(record.id) || deps.files.view(files.key) !== null) return;
    const load = deps.files.load(files.key, files.refs, files.load).then(({ kept, left }) => {
      loading.delete(record.id);
      log(record.id, `files_loaded kept=${kept.length} left=${left.length}`);
      changed();
    });
    loading.set(record.id, load);
  }

  function forgetFiles(record: ForeignMessageRecord): void {
    const files = filesOf(record);
    if (files !== null) void deps.files.forget(files.key).catch(() => log(record.id, 'files_not_deleted'));
  }

  /** During a reload two dashboards run, so only a delivery that is long overdue and not ours counts as cut off. */
  function reopenCutOff(): void {
    const reopened = reopenInterruptedForeignMessages(
      deps.now() - DELIVERY_OVERDUE_MS, sending, 'Overdeck restarted while it sent this, so it may have arrived. Look in the thread, then approve it again if it is not there.',
    );
    if (reopened > 0) changed();
  }

  /** A message that counts has told its writer already when it goes on. */
  function tellThatItWaits(id: string, door: string, payload: unknown, owner: string): void {
    const record = getForeignMessage(id);
    if ((record?.autoAtMs ?? null) !== null) return;
    // The line belongs to the message that asked first.
    const first = doorOf(door)?.status === undefined ? undefined : record?.payload;
    tell(id, door, first ?? payload, WRITER_TEXT.waits(owner), 'waits');
  }

  async function admit(message: ForeignMessage): Promise<Admission> {
    const { door, writer, owner, payload } = message;
    if (owner.id !== null && owner.id === writer.id) return pass('owner');
    const before = getForeignMessageByEvent(message.eventKey);
    if (before !== null) return { waits: before.id };
    const written = await message.read();
    if (written.noModel) return pass('no-model');
    const registered = doorOf(door);
    if (registered === null) throw new Error(`the ${door} door is not registered at the gate`);
    const context = await written.context?.().catch(() => null);

    // Nothing below waits, so two messages cannot both take the last place, and one event cannot come in twice.
    const meanwhile = getForeignMessageByEvent(message.eventKey);
    if (meanwhile !== null) return { waits: meanwhile.id };
    const holds = (): boolean => message.holds?.() !== false;
    // Nobody is told: there is no way back to the writer.
    const disconnected = (entry: string): Admission => {
      log(entry, 'disconnected');
      return { refused: 'disconnected' };
    };
    if (!holds()) return disconnected(deps.newId());
    const name = ownerNameOf(owner.name);
    const comments = registered.comments?.(payload) ?? [];
    const files = Math.max(context?.files ?? 0, registered.files?.refs(payload).length ?? 0);
    // "please answer" with another quote, or with one that nobody can compare, is another question.
    const { quoted = null, quotedWriter = null, quoteMissing } = context ?? {};
    const repeated = files > 0 || quoteMissing === true ? null : repeatForeignMessage({ door, writerId: writer.id, threadKey: written.threadKey, text: written.text, quoted, quotedWriter });
    if (repeated !== null) {
      keepForeignComments(comments, repeated);
      log(repeated, 'repeated');
      changed();
      tellThatItWaits(repeated, door, payload, name);
      return { waits: repeated };
    }
    const id = deps.newId();
    const waiting = countLiveForeignMessages(door, writer.id);
    if (waiting.writer >= WAITING_PER_WRITER) {
      keepForeignComments(comments, null);
      log(id, 'writer_limit');
      tell(id, door, payload, WRITER_TEXT.tooMany(name));
      return { refused: 'writer_limit' };
    }
    if (waiting.all >= WAITING_MAX) {
      keepForeignComments(comments, null);
      log(id, 'list_full');
      tell(id, door, payload, WRITER_TEXT.listFull(name));
      return { refused: 'list_full' };
    }
    const kept: ForeignMessageContext = {
      ownerName: owner.name, quoted: context?.quoted ?? null, quotedWriter: context?.quotedWriter, quoteMissing: context?.quoteMissing,
      thread: context?.thread ?? null, files,
    };
    const isKept = insertForeignMessageWhile({
      id,
      eventKey: message.eventKey,
      kind: 'message',
      parentId: null,
      door,
      payload,
      writerId: writer.id,
      writerName: writer.name,
      placeKey: written.place.key,
      placeLabel: written.place.label,
      threadKey: written.threadKey,
      target: written.target,
      text: written.text,
      context: kept,
      // The box is remembered for a place only while the owner looks at messages of Overdeck (PAN-8465).
      answerFirst: registered.postAnswer !== undefined && deps.showFirst() && getForeignMessageSetting(answerFirstKey(door, written.place.key)) === '1',
      arrivedAtMs: deps.now(),
    }, holds);
    if (!isKept) return disconnected(id);
    keepForeignComments(comments, id);
    log(id, 'waits');
    loadFiles({ id, kind: 'message', door, payload, context: kept });
    changed();
    tellThatItWaits(id, door, payload, name);
    return { waits: id };
  }

  const keptAnswers = makeKeptAnswers({
    now: deps.now,
    newId: deps.newId,
    log,
    takesAnswers: (door) => doorOf(door)?.postAnswer !== undefined,
    loadFiles,
    forgetFiles,
    reopenCutOff,
    changed,
    willCount(id) {
      const record = getForeignMessage(id);
      return record !== null && outgoing.willCount(record);
    },
    showFirst: deps.showFirst,
    sendAndReport: (id) => inBackground(id, atOnce.sendAndReport(id)),
    send: (id) => atOnce.send(id),
    tellWaits: ({ id, door, payload }, ownerName, why) => tell(id, door, payload, (why === 'first' ? WRITER_TEXT.answerWaits : WRITER_TEXT.answerFilesWait)(ownerNameOf(ownerName))),
  });

  // ---- what the owner sees ----

  function attachmentsOf(record: ForeignMessageRecord): ToApproveAttachments | null {
    const files = filesOf(record);
    if (files === null) return null;
    const set = deps.files.view(files.key);
    if (set === null) return { state: 'loading' };
    // What an earlier Send already brought does not go again.
    const arrived = record.kind === 'answer' ? record.passedOn?.kept ?? [] : [];
    return { state: 'ready', kept: set.kept.filter(({ name }) => !arrived.includes(name)).map(({ n, name, type, size, link }) => ({ n, name, type, size, ...(link === undefined ? {} : { link }) })), left: set.left.map(({ name, why }) => ({ name, why: chatFileWhyText(why) })) };
  }

  /** An issue's agent posts no answer. */
  const canHoldAnswer = (record: ForeignMessageRecord): boolean =>
    record.kind === 'message' && record.target.issueId === null && doorOf(record.door)?.postAnswer !== undefined;

  /** The owner looks at this answer first: they chose that for all, or for this one (PAN-8465). */
  const looksFirst = (entryId: string | null | undefined): boolean => deps.showFirst() || (entryId != null && getForeignMessage(entryId)?.answerFirst === true);

  /** A card of Overdeck that would not be one if it were made now. */
  const waitsFromBefore = ({ kind, parentId, context }: ForeignMessageRecord): boolean =>
    kind === 'answer' && (context.prepared !== undefined || context.answerFiles !== undefined || context.mixed === true) && !looksFirst(parentId);

  function entryOf(record: ForeignMessageRecord, people: readonly ForeignMessagePerson[], recipients: readonly ForeignMessageRecipient[]): ToApproveEntry {
    const { context } = record;
    const { prepared } = context;
    const attachments = attachmentsOf(record);
    return {
      id: record.id,
      kind: record.kind,
      service: record.door as MessageService,
      status: record.status,
      revision: record.revision,
      writerId: record.writerId,
      writerName: record.writerName,
      placeLabel: record.placeLabel,
      text: record.text,
      quoted: context.quoted,
      ...(context.quotedWriter === undefined ? {} : { quotedWriter: context.quotedWriter }),
      ...(context.quoteMissing === undefined ? {} : { quoteMissing: context.quoteMissing }),
      ...(context.mixed === undefined ? {} : { mixed: context.mixed }),
      ...(prepared === undefined ? {} : { prepared: { to: prepared.to, ...(prepared.replaced === undefined ? {} : { replaced: prepared.replaced }) } }),
      thread: context.thread,
      files: context.files,
      ...(attachments === null ? {} : { attachments }),
      repeats: record.repeats,
      arrivedAt: new Date(record.arrivedAtMs).toISOString(),
      target: deps.describeTarget(record.target),
      answerFirst: canHoldAnswer(record) ? record.answerFirst : null,
      answers: record.parentId === null ? null : getForeignMessage(record.parentId)?.text ?? null,
      lastError: record.lastError,
      ...(record.kind === 'message' ? { automatic: automaticOf(record, countdown.ruleOf(record, people)) } : outgoing.partOf(record, recipients)),
      ...(waitsFromBefore(record) ? { newOnesGoOut: true as const } : {}),
    };
  }

  function decidedOf(record: ForeignMessageRecord): ToApproveDecided {
    return {
      id: record.id,
      kind: record.kind,
      service: record.door as MessageService,
      status: record.status,
      writerId: record.writerId,
      writerName: record.writerName,
      placeLabel: record.placeLabel,
      text: record.text,
      arrivedAt: new Date(record.arrivedAtMs).toISOString(),
      endedAt: new Date(record.endedAtMs ?? record.arrivedAtMs).toISOString(),
      editedText: record.editedText,
      reason: record.reason,
      // A try that failed, or that started nothing, passed nothing on.
      ...(record.status !== 'sent' || record.reason !== null || record.passedOn === null ? {} : {
        files: { passedOn: record.passedOn.kept, left: record.passedOn.left.map(({ name, why }) => ({ name, why: chatFileWhyText(why) })) },
      }),
      ...(record.status === 'sent' && record.autoSeconds !== null ? { automaticAfter: record.autoSeconds } : {}),
      ...(record.context.prepared === undefined ? {} : { prepared: true }),
    };
  }

  const peopleNow = (people = listForeignMessagePeople()): Required<Pick<ToApproveFeed, 'people' | 'recipients' | 'paused' | 'showFirst'>> => ({
    showFirst: deps.showFirst(),
    people: people.map(({ id, door, writerId, writerName, seconds, sinceMs }) => ({
      id, service: door as MessageService, writerId, writerName, seconds, since: new Date(sinceMs).toISOString(),
    })),
    recipients: recipientsNow(),
    paused: isAutomaticPaused(),
  });

  /** Nothing in it changes by itself, so a reader can compare two answers to see whether anything changed. */
  async function feed(): Promise<ToApproveFeed> {
    reopenCutOff();
    const people = listForeignMessagePeople();
    const recipients = listForeignMessageRecipients();
    return {
      entries: listLiveForeignMessages().filter(({ context }) => context.atOnce === undefined).map((record) => entryOf(record, people, recipients)),
      decided: listEndedForeignMessages(DECIDED_SHOWN).map(decidedOf),
      othersCanWrite: await deps.othersCanWrite(),
      noticeSeen: getForeignMessageSetting(NOTICE_SEEN) !== null,
      ...peopleNow(people),
    };
  }

  async function list(credential: DashboardCredential | null): Promise<GateResult> {
    return isPersonCredential(credential) ? { status: 200, body: await feed() } : NOT_OWNER;
  }

  /** One file of an entry that has not ended. */
  async function file(credential: DashboardCredential | null, id: string, n: number): Promise<GateResult | GateFile> {
    if (!isPersonCredential(credential)) return NOT_OWNER;
    const record = getForeignMessage(id);
    const files = record === null || (record.status !== 'waiting' && record.status !== 'sending') ? null : filesOf(record);
    const known = files === null ? undefined : deps.files.view(files.key)?.kept.find((one) => one.n === n);
    const bytes = files === null || known === undefined ? null : await deps.files.read(files.key, n);
    return known === undefined || bytes === null ? NO_FILE : { file: { name: known.name, type: known.type, bytes } };
  }

  // ---- what the owner decides ----

  /** The entry a decision may act on, or why it may not. */
  function decidable(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): ForeignMessageRecord | GateResult {
    if (!isPersonCredential(credential)) return NOT_OWNER;
    reopenCutOff();
    const { revision } = body;
    if (typeof revision !== 'number' || !Number.isInteger(revision)) return refuse(400, 'bad-decision', 'revision must be the number of the text you read');
    const record = getForeignMessage(id);
    if (record === null) return UNKNOWN;
    if (record.status !== 'waiting' || record.context.atOnce !== undefined) return DECIDED;
    return record.revision === revision ? record : OLD_REVISION;
  }

  const isResult = (value: ForeignMessageRecord | GateResult): value is GateResult => 'body' in value;

  function notSent(record: ForeignMessageRecord, reason: string): GateResult {
    reopenForeignMessage(record.id, record.revision, reason);
    log(record.id, 'not_sent');
    return refuse(502, 'not-sent', reason);
  }

  async function approve(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): Promise<GateResult> {
    const record = decidable(credential, id, body);
    if (isResult(record)) return record;
    const { text, projectKey = null, answerFirst, withFiles = false, linksShown = false, withoutFiles = false } = body;
    if (text !== undefined && (typeof text !== 'string' || text.trim() === '' || text.length > TO_APPROVE_TEXT_MAX)) {
      return refuse(400, 'bad-decision', `text must be 1 to ${TO_APPROVE_TEXT_MAX} characters`);
    }
    if (answerFirst !== undefined && typeof answerFirst !== 'boolean') return refuse(400, 'bad-decision', 'answerFirst must be true or false');
    if (typeof withFiles !== 'boolean') return refuse(400, 'bad-decision', 'withFiles must be true or false');
    if (typeof linksShown !== 'boolean') return refuse(400, 'bad-decision', 'linksShown must be true or false');
    if (typeof withoutFiles !== 'boolean' || (withoutFiles && (withFiles || record.kind !== 'answer'))) return refuse(400, 'bad-decision', 'withoutFiles is for an answer, and not together with withFiles');
    return deliver(record, {
      text: text as string | undefined, projectKey: projectKey as string | null, answerFirst, withFiles, linksShown, withoutFiles, by: { press: credentialKey(credential) },
    });
  }

  /** The one way on for an entry, after a press and at the end of a countdown. Nothing waits before the claim. */
  async function deliver(record: ForeignMessageRecord, { text, projectKey, answerFirst, withFiles, linksShown = false, withoutFiles = false, by }: Delivery): Promise<GateResult> {
    const { id } = record;
    const { projects } = record.target;
    if (projectKey !== null && !projects.some(({ key }) => key === projectKey)) return refuse(400, 'unknown-project', 'Pick one of the projects in the list.');
    if (projects.length > 0 && projectKey === null) return refuse(400, 'choose-project', 'The message names no project. Pick one, then approve it.');
    const door = doorOf(record.door);
    if (door === null) return serviceOff(record);
    const files = filesOf(record);
    if (files !== null && deps.files.view(files.key) === null) {
      loadFiles(record);
      return FILES_LOADING;
    }

    const editedText = text === undefined || text === record.text ? null : text;
    const loaded = files === null ? null : deps.files.view(files.key)?.kept.length;
    const hasText = (editedText ?? record.text).trim() !== '';
    // A quoted message is something to send too (PAN-8019).
    if (withFiles && loaded === 0 && !hasText && !record.context.quoted) return NOTHING_TO_SEND;
    const shown = withFiles && !linksShown ? attachmentsOf(record) : null;
    if (shown?.state === 'ready' && shown.kept.some(({ link }) => link !== undefined)) {
      log(id, 'links_not_shown');
      return LINKS_NOT_SHOWN;
    }
    // Last of the checks, so a yes that fails for another reason does not count as the first one.
    if ('press' in by && !withFiles && !withoutFiles && loaded) {
      const mark = `${record.revision}:${by.press}`;
      const before = refusedYes.get(id);
      if (!hasText || before?.mark !== mark || deps.now() - before.at > TEXT_ONLY_YES_MS) {
        refusedYes.set(id, { mark, at: deps.now() });
        log(id, 'files_not_shown');
        return filesNotShown(record.context.files, hasText);
      }
    }
    const holds = door.postAnswer !== undefined && (answerFirst ?? record.answerFirst);
    const automatic = 'automaticAtMs' in by;
    const claim = { editedText, answerFirst: holds, nowMs: deps.now(), ...(automatic ? { automaticAtMs: by.automaticAtMs } : {}) };
    if (!claimForeignMessage(id, record.revision, claim)) return DECIDED;
    sending.add(id);
    changed();
    try {
      return record.kind === 'answer'
        ? await sendAnswer(record, door, { text: editedText ?? record.text, withFiles, automatic })
        : await send(record, door, { text: editedText ?? record.text, projectKey, holds, withFiles, automatic });
    } catch (error) {
      return notSent(record, `Not sent: ${messageOf(error)}`);
    } finally {
      sending.delete(id);
      changed();
    }
  }

  async function send(record: ForeignMessageRecord, door: GateDoor<unknown>, as: { text: string; projectKey: string | null; holds: boolean; withFiles: boolean; automatic: boolean }): Promise<GateResult> {
    const { id, revision, payload } = record;
    const writer = record.writerName ?? 'The writer';
    const owner = ownerNameOf(record.context.ownerName);
    let allowed: boolean;
    try {
      allowed = await door.allowed(payload);
    } catch {
      return notSent(record, 'Not sent: Overdeck could not read who may write now. Try again.');
    }
    if (!allowed) {
      endForeignMessage(id, revision, 'sending', { status: 'declined', nowMs: deps.now() });
      forgetFiles(record);
      log(id, 'writer_removed');
      tell(id, record.door, payload, as.automatic ? WRITER_TEXT.mayNotWrite(owner) : WRITER_TEXT.declined(owner, null));
      return refuse(409, 'writer-removed', `${writer} is not on your list any more, so nothing was sent.`);
    }
    const now = await door.current(payload).catch(() => 'unknown' as const);
    if (now === 'gone') {
      endForeignMessage(id, revision, 'sending', { status: 'withdrawn', nowMs: deps.now() });
      forgetFiles(record);
      log(id, 'withdrawn');
      return refuse(409, 'withdrawn', `${writer} deleted the message, so nothing was sent.`);
    }
    if (typeof now === 'object' && now.text !== record.text) {
      replaceForeignMessageText(id, revision, now.text, `${writer} changed the message. Read it again.`);
      log(id, 'changed');
      return OLD_REVISION;
    }

    if (door.postAnswer !== undefined && deps.showFirst()) setForeignMessageSetting(answerFirstKey(record.door, record.placeKey), as.holds ? '1' : '0');
    const files = filesOf(record);
    if (files !== null) {
      // Before the delivery, which can end before `sent` runs and writes what it knows better.
      const set = (as.withFiles ? deps.files.view(files.key) : null) ?? allLeft(files.refs, as.withFiles ? 'not_loaded' : 'not_approved');
      setForeignMessageFiles(id, { kept: set.kept.map(({ name }) => name), left: set.left.map(({ name, why }) => ({ name, why })) });
    }
    const result = await door.run(
      payload,
      {
        text: as.text, target: record.target, projectKey: as.projectKey, context: record.context, withFiles: as.withFiles,
        writer: { id: record.writerId, name: record.writerName, ...(as.automatic ? { automatic: true } : {}) },
      },
      pass('approval', id, as.automatic),
    );
    if (!result.ok) return notSent(record, `Not sent: ${result.reason}`);
    // Else the delivery deletes them, which a tied conversation may take long for.
    if (!as.withFiles || result.nothingStarted !== undefined) forgetFiles(record);
    // Only now: a message that was not sent waits again, and its writer has heard nothing.
    if (result.nothingStarted === undefined) tell(id, record.door, payload, as.automatic ? COUNTDOWN_TEXT.wentOn : WRITER_TEXT.approved(owner), 'approved');
    else tell(id, record.door, payload, result.nothingStarted);
    return sent(record, result.nothingStarted, as.automatic);
  }

  async function sendAnswer(record: ForeignMessageRecord, door: GateDoor<unknown>, as: { text: string; withFiles: boolean; automatic: boolean }): Promise<GateResult> {
    if (door.postAnswer === undefined) return notSent(record, 'Not sent: this service takes no answers.');
    const { answerFiles } = record.context;
    if (answerFiles === undefined) {
      await door.postAnswer(record.payload, as.text);
      return sent(record, null, as.automatic);
    }
    const notArrived = await answerFileSender.send(record, answerFiles, {
      postText: (text) => door.postAnswer!(record.payload, text),
      postFiles: door.postFiles === undefined ? null : (files, how) => door.postFiles!(record.payload, files, how),
    }, as);
    if (notArrived !== null) return notSent(record, notArrived);
    forgetFiles(record);
    return sent(record, null, as.automatic);
  }

  function sent(record: ForeignMessageRecord, nothingStarted: string | null = null, automatic = false): GateResult {
    endForeignMessage(record.id, record.revision, 'sending', { status: 'sent', reason: nothingStarted, nowMs: deps.now() });
    log(record.id, nothingStarted === null ? 'sent' : 'nothing_started');
    if (!automatic) noteOperatorAnswer(`msg:${record.id}`, deps.now());
    return { status: 200, body: { id: record.id, status: 'sent', nothingStarted } };
  }

  function decline(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): GateResult {
    const record = decidable(credential, id, body);
    if (isResult(record)) return record;
    const given = body['reason'];
    if (given !== undefined && (typeof given !== 'string' || given.length > TO_APPROVE_REASON_MAX)) {
      return refuse(400, 'bad-decision', `reason must be at most ${TO_APPROVE_REASON_MAX} characters`);
    }
    const reason = given?.trim() || null;
    if (!endForeignMessage(id, record.revision, 'waiting', { status: 'declined', reason, nowMs: deps.now() })) return DECIDED;
    forgetFiles(record);
    log(id, 'declined');
    noteOperatorAnswer(`msg:${id}`, deps.now());
    const owner = ownerNameOf(record.context.ownerName);
    if (record.context.prepared === undefined) tell(id, record.door, record.payload, record.kind === 'answer' ? WRITER_TEXT.answerKept(owner) : WRITER_TEXT.declined(owner, reason));
    changed();
    return { status: 200, body: { id, status: 'declined' } };
  }

  // ---- the countdown ----

  /**
   * Switches it on for the writer of a waiting message, in all places of their account. The message counts at once. For a
   * message of Overdeck: for the person that it is for, in this place only, and the service has to say first who is there.
   */
  function switchOn(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): GateResult | Promise<GateResult> {
    if (!isPersonCredential(credential)) return NOT_OWNER;
    const { seconds, answerFirst } = body;
    if (!isSeconds(seconds)) return BAD_SECONDS;
    if (answerFirst !== undefined && typeof answerFirst !== 'boolean') return refuse(400, 'bad-decision', 'answerFirst must be true or false');
    const record = getForeignMessage(id);
    if (record === null) return UNKNOWN;
    if (record.status !== 'waiting') return DECIDED;
    if (isOutgoing(record)) {
      if (answerFirst !== undefined) return NO_ANSWER_TO_HOLD;
      if (!deps.showFirst()) return GOES_OUT_AT_ONCE;
      return outgoing.switchOn(record, seconds).then((refused) => {
        if (refused !== null) return refused;
        changed();
        return { status: 200, body: peopleNow() };
      });
    }
    if (record.kind !== 'message') return refuse(400, 'is-answer', 'An answer without files never goes out by itself.');
    const account = accountOf(record);
    if (account === null) return serviceOff(record);
    if (answerFirst !== undefined) {
      if (!canHoldAnswer(record)) return NO_ANSWER_TO_HOLD;
      if (!setForeignMessageAnswerFirst(id, record.revision, answerFirst)) return DECIDED;
    }
    const { door, writerId, writerName } = record;
    const isNew = putForeignMessagePerson({ id: deps.newId().replace(/^m-/, 'p-'), door, account, writerId, writerName, seconds, sinceMs: deps.now() });
    if (isNew) {
      for (const other of listLiveForeignMessages()) {
        if (other.door === door && other.writerId === writerId && accountOf(other) === account) releaseForeignMessage(other.id);
      }
    }
    log(id, 'automatic_on');
    changed();
    return { status: 200, body: peopleNow() };
  }

  /** Stops the countdown of this message only. It is no error when it does not count. */
  function hold(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): GateResult {
    const record = decidable(credential, id, body);
    if (isResult(record)) return record === DECIDED ? GOES_ON_ALREADY : record;
    if ((record.kind === 'message' || isOutgoing(record)) && holdForeignMessage(id, record.revision)) {
      log(id, 'held');
      changed();
    }
    return { status: 200, body: { id, status: 'waiting' } };
  }

  /** Stores "Show me the answer first" before the yes, because at zero there is no page to ask. */
  function setAnswerFirst(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): GateResult {
    const record = decidable(credential, id, body);
    if (isResult(record)) return record;
    const { answerFirst } = body;
    if (typeof answerFirst !== 'boolean') return refuse(400, 'bad-decision', 'answerFirst must be true or false');
    if (!canHoldAnswer(record)) return NO_ANSWER_TO_HOLD;
    if (!setForeignMessageAnswerFirst(id, record.revision, answerFirst)) return DECIDED;
    changed();
    return { status: 200, body: { id, answerFirst } };
  }

  /** Changes or removes one person of either direction, or pauses all of them, or turns "show them to me first" on or off. */
  function changePeople(credential: DashboardCredential | null, body: Record<string, unknown>): GateResult | Promise<GateResult> {
    if (!isPersonCredential(credential)) return NOT_OWNER;
    const { id, seconds, remove, paused, showFirst } = body;
    if (showFirst !== undefined) {
      if (typeof showFirst !== 'boolean' || id !== undefined || paused !== undefined) return BAD_PEOPLE;
      return deps.saveShowFirst(showFirst).then(() => {
        changed();
        return { status: 200, body: peopleNow() };
      }, (error: unknown) => refuse(422, 'setting-not-saved', messageOf(error)));
    }
    if (typeof paused === 'boolean' && id === undefined) {
      setAutomaticPaused(paused);
    } else if (typeof id !== 'string' || paused !== undefined || (remove === undefined) === (seconds === undefined) || (remove !== undefined && remove !== true)) {
      return BAD_PEOPLE;
    } else if (remove === true) {
      if (!deleteForeignMessagePerson(id) && !deleteForeignMessageRecipient(id)) return NO_PERSON;
    } else if (!isSeconds(seconds)) {
      return BAD_SECONDS;
    } else if (!setForeignMessagePersonSeconds(id, seconds) && !setForeignMessageRecipientSeconds(id, seconds)) {
      return NO_PERSON;
    }
    changed();
    return { status: 200, body: peopleNow() };
  }

  function noticeSeen(credential: DashboardCredential | null): GateResult {
    if (!isPersonCredential(credential)) return NOT_OWNER;
    setForeignMessageSetting(NOTICE_SEEN, new Date(deps.now()).toISOString());
    changed();
    return { status: 200, body: { noticeSeen: true } };
  }

  /** Entries from before PAN-7937 have no comment yet. It is in their payload, so this must run before they are deleted. */
  function keepMissingComments(): void {
    for (const record of [...listLiveForeignMessages(), ...listEndedForeignMessages(-1)]) {
      if (record.kind === 'message') keepForeignComments(doorOf(record.door)?.comments?.(record.payload) ?? [], record.id);
    }
  }

  /**
   * The operator disconnected this account. What waits or is being sent from there loses its words and files, and no countdown runs for
   * anybody of it any more, so that a later connection of the same account begins with nothing. Nobody is told: there is no way back to the
   * writer. It needs no registered door.
   */
  function forgetAccount<P>(door: MessageService, account: string, facts: AccountFacts<P>): void {
    for (const person of listForeignMessagePeople()) if (person.door === door && person.account === account) deleteForeignMessagePerson(person.id);
    forgetRecipients(door, account);
    for (const record of listLiveForeignMessages()) {
      const payload = record.payload as P;
      if (record.door !== door || facts.account(payload) !== account || !purgeForeignMessage(record.id, deps.now())) continue;
      void deps.files.forget(record.context.answerFiles?.key ?? facts.fileKey(payload)).catch(() => log(record.id, 'files_not_deleted'));
      log(record.id, 'disconnected');
    }
    changed();
  }

  /** The conversation of this channel or space was disconnected, or another one took it. The yes of the owner was for what that one sent. */
  function forgetPlace(door: MessageService, account: string, placeKey: string): void {
    forgetRecipients(door, account, placeKey);
    changed();
  }

  /** Ends what waited too long, deletes what ended long ago, and loads the files that are missing. */
  function sweep(): void {
    reopenCutOff();
    keepMissingComments();
    const nowMs = deps.now();
    for (const [id, { at }] of refusedYes) if (nowMs - at > TEXT_ONLY_YES_MS) refusedYes.delete(id);
    let any = deleteForeignMessagesEndedBefore(nowMs - KEPT_AFTER_END_MS) > 0;
    for (const record of listForeignMessagesWaitingSince(nowMs - EXPIRES_AFTER_MS)) {
      if (!endForeignMessage(record.id, record.revision, 'waiting', { status: 'expired', nowMs })) continue;
      any = true;
      forgetFiles(record);
      log(record.id, 'expired');
      const owner = ownerNameOf(record.context.ownerName);
      if (record.context.prepared === undefined) tell(record.id, record.door, record.payload, record.kind === 'answer' ? WRITER_TEXT.answerKept(owner) : WRITER_TEXT.expired(owner));
    }
    // What a restart left of the messages that go out at once.
    inBackground('recover', atOnce.recover());
    // After a restart nobody has loaded them, or they are on the disk and not yet known.
    for (const record of listLiveForeignMessages()) if (record.status === 'waiting') loadFiles(record);
    if (any) changed();
  }

  return {
    /** Returns the function that takes the door away again. */
    register<P>(door: GateDoor<P>): () => void {
      doors.set(door.name, door as GateDoor<unknown>);
      return () => {
        if (doors.get(door.name) === door as GateDoor<unknown>) doors.delete(door.name);
      };
    },
    /** Who wrote a stored message, for a job made from it (PAN-8187). Null for an unknown one, and while its service is off. */
    originOf(id: string): { door: string; account: string; writer: { id: string; name: string | null } } | null {
      const record = getForeignMessage(id);
      const account = record?.kind === 'message' ? accountOf(record) : null;
      return record && account !== null
        ? { door: record.door, account, writer: { id: record.writerId, name: record.writerName } }
        : null;
    },
    admit,
    ...keptAnswers,
    looksFirst,
    showFirst: deps.showFirst,
    /** Whoever runs the connected chats says how words reach a conversation (PAN-8465). */
    tellConversations(tellOne: (conversation: string, text: string) => void): void {
      notify = tellOne;
    },
    refusesFiles: answerFileSender.refuses,
    feed,
    list,
    file,
    approve,
    decline,
    switchOn,
    hold,
    setAnswerFirst,
    changePeople,
    noticeSeen,
    forgetAccount,
    forgetPlace,
    sweep,
    /** Starts, stops and ends the countdowns. The primary dashboard calls it every second. */
    tick: countdown.tick,
    /** Hears about every change of the list. */
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Resolves once every post to a writer and every load of files has settled (tests). */
    async idle(): Promise<void> {
      while (posts.size + loading.size > 0) await Promise.all([...posts, ...loading.values()]);
    },
  };
}

export type ApprovalGate = ReturnType<typeof makeApprovalGate>;

export const approvalGate: ApprovalGate = makeApprovalGate({
  now: () => Date.now(),
  newId: () => `m-${randomBytes(6).toString('hex')}`,
  describeTarget,
  othersCanWrite,
  files: chatFiles,
  people: placePeople,
  showFirst: showsOutgoingFirst,
  saveShowFirst: saveShowOutgoingFirst,
  log: (line) => console.info(line),
});
