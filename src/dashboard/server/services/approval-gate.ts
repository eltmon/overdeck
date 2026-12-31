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
 *
 * Send posts the files of an answer first and the text after them, so no text promises a file that did not come.
 * What arrived is noted for each file, and a second Send posts only the others. A file that was kept for the answer
 * and does not go is named in the text. A place whose service does not allow files is remembered for 7 days.
 *
 * The files of a message (PAN-7891) are loaded as soon as its entry is stored, and nobody waits for that: the
 * intake takes one event at a time. Until they are there the entry cannot be approved, because the owner approves
 * the bytes that the card shows. A yes sends them with `withFiles`, which an older page does not know. So a yes
 * without it is refused once with a text that such a page shows (PAN-7966), and a second one from the same sign-in
 * within 10 minutes sends the text alone. What ends an entry deletes the files; after a yes, whoever delivers the
 * message does.
 *
 * The gate remembers which tracker comment a message came from, also of one it refused for lack of room
 * (PAN-7937), so the prompts can hold back what the owner did not approve (`foreign-comments.ts`).
 *
 * The log carries ids and outcomes only, never a text or a name. The timer (`approval-gate-boot.ts`)
 * ends what waited 7 days and deletes what ended 30 days ago.
 */
import { randomBytes } from 'node:crypto';

import {
  type ChatFileRef,
  chatFileWhyText,
  type DelegationProvider,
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
  answerWithFilesKey,
  claimForeignMessage,
  countLiveForeignMessages,
  deleteForeignMessagesEndedBefore,
  endForeignMessage,
  type ForeignCommentRef,
  type ForeignMessageContext,
  type ForeignMessageRecord,
  getForeignMessage,
  getForeignMessageByEvent,
  getForeignMessageSetting,
  insertForeignMessage,
  keepForeignComments,
  listEndedForeignMessages,
  listForeignMessagesWaitingSince,
  listLiveForeignMessages,
  reopenForeignMessage,
  reopenInterruptedForeignMessages,
  repeatForeignMessage,
  replaceForeignMessageText,
  setForeignMessageFiles,
  setForeignMessageSetting,
} from '../../../lib/overdeck/foreign-message-records.js';
import { noteOperatorAnswer } from '../../../lib/push/operator-answers.js';
import { credentialKey, isPersonCredential } from '../person-credential.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { describeTarget, othersCanWrite } from './approval-gate-facts.js';
import { withNotSent } from './chat-file-lines.js';
import { allLeft, type ChatFileLoader, chatFiles, type ChatFiles, type ChatFileSet } from './chat-files.js';

export const WAITING_PER_WRITER = 5;
export const WAITING_MAX = 200;
export const EXPIRES_AFTER_MS = 7 * 24 * 3_600_000;
export const KEPT_AFTER_END_MS = 30 * 24 * 3_600_000;
export const DECIDED_SHOWN = 20;
/** Longer than any delivery takes. */
export const DELIVERY_OVERDUE_MS = 3 * 60_000;
/** How long the files of an answer may take in all. With the text after them it stays below `DELIVERY_OVERDUE_MS`. */
export const FILES_SEND_MS = 120_000;
/** How long conversations hear that a place takes no files, after its service refused one. */
export const FILES_REFUSED_MS = 7 * 24 * 3_600_000;
/** How long after a refused yes a second one sends the text without the files. */
export const TEXT_ONLY_YES_MS = 10 * 60_000;

const NOTICE_SEEN = 'notice_seen';
const answerFirstKey = (door: string, placeKey: string): string => `answer_first:${door}:${placeKey}`;
const filesRefusedKey = (door: string, placeKey: string): string => `files_refused:${door}:${placeKey}`;

const SERVICE_NAMES: Record<DelegationProvider, string> = {
  slack: 'Slack', 'google-chat': 'Google Chat', linear: 'Linear', github: 'GitHub', jira: 'Jira', rally: 'Rally',
};

declare const passed: unique symbol;

/** Proof that the gate let a message through. Only this module makes one. */
export interface Passed {
  readonly [passed]: true;
  readonly by: 'owner' | 'approval' | 'no-model';
  readonly entryId?: string;
}

const pass = (by: Passed['by'], entryId?: string): Passed => ({ by, ...(entryId === undefined ? {} : { entryId }) }) as Passed;

/** The message as the owner let it through. */
export interface ApprovedMessage {
  readonly text: string;
  /** Where it would have gone when it came. The door decides again. */
  readonly target: MessageTarget;
  /** The owner's choice, when the message named no project. */
  readonly projectKey: string | null;
  readonly writer: { readonly id: string; readonly name: string | null };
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

export interface AnswerFile {
  readonly name: string;
  readonly type: string;
  readonly bytes: Buffer;
}

/** How a door posts files: it calls `arrived` once for each one that the place has, and stops at `signal` with its reason. */
export interface PostFilesHow {
  arrived(name: string): void;
  readonly signal: AbortSignal;
}

/** The service does not let Overdeck send files. `sentence` is for the owner, `forPlace`: it holds for this place. */
export class AnswerFilesRefused extends Error {
  constructor(sentence: string, readonly forPlace: boolean) {
    super(sentence);
    this.name = 'AnswerFilesRefused';
  }
}

/** What one service gives the gate. `P` is plain data that survives a restart. */
export interface GateDoor<P> {
  readonly name: DelegationProvider;
  /** Posts a fixed text where the writer wrote. */
  tell(payload: P, text: string): Promise<void>;
  /** Is the writer still on the list? Asked freshly; throws when the list cannot be read. */
  allowed(payload: P): Promise<boolean>;
  /** The message as it is now, in the form the owner read it. */
  current(payload: P): Promise<'same' | 'gone' | 'unknown' | { readonly text: string }>;
  /** Hands the message on. */
  run(payload: P, as: ApprovedMessage, passed: Passed): Promise<RunResult>;
  /** Posts a held answer. Absent where no answer of a model is posted. */
  postAnswer?(payload: P, text: string): Promise<void>;
  /** Posts the files of a held answer where `postAnswer` posts its text. Throws when one did not arrive. */
  postFiles?(payload: P, files: readonly AnswerFile[], how: PostFilesHow): Promise<void>;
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
  readonly door: DelegationProvider;
  /** One event, one entry (`delegationKey`). */
  readonly eventKey: string;
  readonly payload: unknown;
  readonly writer: { readonly id: string; readonly name: string | null };
  /** `id` is null when the service does not say who the owner is, or it could not be read. */
  readonly owner: { readonly id: string | null; readonly name: string | null };
  /** Not asked for a message of the owner. */
  read(): Promise<WrittenMessage>;
}

/** Whose question a kept answer belongs to: an approved message, or one of the owner. */
export type AnswerSource =
  | { readonly entryId: string }
  | {
      readonly door: DelegationProvider;
      readonly payload: unknown;
      readonly writer: { readonly id: string; readonly name: string | null };
      readonly place: { readonly key: string; readonly label: string };
      readonly threadKey: string;
      readonly conversation: string;
    };

/** Why an answer is kept without the wish to see it first. */
export interface KeptAnswer {
  /** Something else spoke in its turn. */
  readonly mixed?: true;
  readonly files?: ForeignMessageContext['answerFiles'];
}

export type Admission = Passed | { readonly waits: string } | { readonly refused: 'writer_limit' | 'list_full' };

export const isPassed = (admission: Admission): admission is Passed => 'by' in admission;

export interface GateResult {
  readonly status: number;
  readonly body: Record<string, unknown> | ToApproveFeed;
}

export interface GateFile {
  readonly file: { readonly name: string; readonly type: string; readonly bytes: Buffer };
}

export interface ApprovalGateDeps {
  now(): number;
  newId(): string;
  describeTarget(target: MessageTarget): ToApproveTarget;
  othersCanWrite(): Promise<boolean>;
  readonly files: Pick<ChatFiles, 'load' | 'view' | 'read' | 'forget'>;
  log(line: string): void;
}

/** What the writer reads. The texts name the owner, and never say that a message was edited. */
export const WRITER_TEXT = {
  waits: (owner: string) => `Your message waits for ${owner}'s approval. No model has read it.`,
  approved: (owner: string) => `${sentence(owner)} approved your message. Overdeck works on it now.`,
  declined: (owner: string, reason: string | null) => `${sentence(owner)} declined your message.${reason === null ? '' : ` They wrote: "${reason}"`}`,
  tooMany: (owner: string) => `You have ${WAITING_PER_WRITER} messages waiting for ${owner}. Wait until they have answered one.`,
  listFull: (owner: string) => `Too many messages wait for ${owner}, so yours was not kept. Send it again later.`,
  expired: (owner: string) => `${sentence(owner)} did not answer within 7 days, so nothing ran. Send it again if you still need it.`,
  answerWaits: (owner: string) => `The answer waits for ${owner}.`,
  answerFilesWait: (owner: string) => `The answer has files, so it waits for ${owner}.`,
  answerKept: (owner: string) => `${sentence(owner)} does not share an answer.`,
} as const;

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const ownerNameOf = (name: string | null): string => name ?? 'the owner';

const refuse = (status: number, code: string, error: string): GateResult => ({ status, body: { error, code } });
const NOT_OWNER = refuse(403, 'owner-only', 'Only the owner can read or decide messages in To approve, from their own sign-in.');
const UNKNOWN = refuse(404, 'unknown-message', 'There is no such message. It may have been deleted 30 days after it ended.');
const DECIDED = refuse(409, 'already-decided', 'This message was already decided. Nothing was sent.');
const OLD_REVISION = refuse(409, 'changed', 'The message changed after you read it. Read it again, then decide.');

const FILES_LOADING = refuse(409, 'files-loading', 'Overdeck still loads the files of this message. Try again in a moment.');
const NOTHING_TO_SEND = refuse(409, 'nothing-to-send', 'The message has no words, and none of its files can be passed on. Add a text, or decline it.');
const NO_FILE = refuse(404, 'unknown-file', 'There is no such file. The files of a message are deleted when it was decided.');

/** The yes of a page that cannot show the files. `count` is the number that its card names. */
function filesNotShown(count: number, hasText: boolean): GateResult {
  const [files, them] = count === 1 ? ['1 file', 'it'] : [`${count} files`, 'them'];
  const what = hasText ? files : `${files} and no text`;
  const error = `This message has ${what}, and this page is too old to pass ${them} on. Reload the page or update the app.`;
  return refuse(409, 'files-not-shown', hasText ? `${error} To send only the text, approve again.` : error);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const asSentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

export function makeApprovalGate(deps: ApprovalGateDeps) {
  const doors = new Map<DelegationProvider, GateDoor<unknown>>();
  /** The entries this process is sending right now. */
  const sending = new Set<string>();
  const listeners = new Set<() => void>();
  const posts = new Set<Promise<void>>();
  /** By entry id. */
  const loading = new Map<string, Promise<void>>();
  /** By entry id: the last yes that was refused because it named no files. A restart forgets it, so it is refused again. */
  const refusedYes = new Map<string, { readonly mark: string; readonly at: number }>();

  const changed = (): void => {
    for (const listener of listeners) listener();
  };
  const log = (id: string, outcome: string): void => deps.log(`[to-approve] ${id} ${outcome}`);
  const doorOf = (name: string): GateDoor<unknown> | null => doors.get(name as DelegationProvider) ?? null;

  /** Posts to the writer. Nobody waits for it, and a failure changes nothing. */
  function tell(id: string, door: string, payload: unknown, text: string): void {
    const target = doorOf(door);
    if (target === null) return log(id, 'writer_not_told');
    const post = (async () => target.tell(payload, text))().catch(() => log(id, 'writer_not_told'));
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
      tell(repeated, door, payload, WRITER_TEXT.waits(name));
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
    insertForeignMessage({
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
      answerFirst: registered.postAnswer !== undefined && getForeignMessageSetting(answerFirstKey(door, written.place.key)) === '1',
      arrivedAtMs: deps.now(),
    });
    keepForeignComments(comments, id);
    log(id, 'waits');
    loadFiles({ id, kind: 'message', door, payload, context: kept });
    changed();
    tell(id, door, payload, WRITER_TEXT.waits(name));
    return { waits: id };
  }

  /**
   * Keeps an answer for the owner when one of the messages it may answer was approved with "Show me the answer
   * first". False: post it. `answer` names it, so a second look at the same answer makes no second entry.
   */
  function holdAnswer(entryIds: readonly string[], answer: string, text: string): boolean {
    const asked = entryIds.map(getForeignMessage);
    const parent = asked.findLast((record) => record?.answerFirst);
    if (parent === undefined || parent === null) {
      // An entry is kept for 30 days, so one that is missing is a lost database. Nobody knows what the owner chose.
      const isLost = asked.includes(null);
      if (isLost) deps.log(`[to-approve] ${entryIds.join(',')} answer_not_posted`);
      return isLost;
    }
    const eventKey = `answer:${parent.id}:${answer}`;
    if (getForeignMessageByEvent(eventKey) !== null) return true;
    const { door, payload, writerId, writerName, placeKey, placeLabel, threadKey, target, context } = parent;
    const id = deps.newId();
    insertForeignMessage({
      id, eventKey, kind: 'answer', parentId: parent.id, door, payload, writerId, writerName, placeKey, placeLabel, threadKey, text,
      target: { ...target, projects: [] },
      context: { ownerName: context.ownerName, quoted: null, thread: null, files: 0 },
      answerFirst: false,
      arrivedAtMs: deps.now(),
    });
    log(id, 'answer_waits');
    changed();
    tell(id, door, payload, WRITER_TEXT.answerWaits(ownerNameOf(context.ownerName)));
    return true;
  }

  /**
   * Keeps the answer of a turn in which something else spoke, because it may be private, or one with files: only the
   * owner can send it. `answer` names it, as in `holdAnswer`. Of a mixed one the caller tells the thread. False when it
   * could never be posted.
   */
  function keepAnswer(from: AnswerSource, answer: string, text: string, { mixed, files }: KeptAnswer): boolean {
    const eventKey = files === undefined ? `answer:mixed:${answer}` : answerWithFilesKey(answer);
    if (getForeignMessageByEvent(eventKey) !== null) return true;
    const parent = 'entryId' in from ? getForeignMessage(from.entryId) : null;
    if ('entryId' in from && parent === null) return false;
    const source = 'entryId' in from ? parent! : {
      door: from.door, payload: from.payload, writerId: from.writer.id, writerName: from.writer.name, placeKey: from.place.key, placeLabel: from.place.label, threadKey: from.threadKey,
      target: { issueId: null, conversation: from.conversation, projectKey: null }, context: { ownerName: from.writer.name },
    };
    const { door, payload, writerId, writerName, placeKey, placeLabel, threadKey, target, context } = source;
    if (text.trim() === '' || doorOf(door)?.postAnswer === undefined) return false;
    const id = deps.newId();
    insertForeignMessage({
      id, eventKey, kind: 'answer', parentId: parent?.id ?? null, door, payload, writerId, writerName, placeKey, placeLabel, threadKey, text,
      target: { ...target, projects: [] },
      context: { ownerName: context.ownerName, quoted: null, thread: null, files: files?.names.length ?? 0, ...(mixed ? { mixed } : {}), ...(files === undefined ? {} : { answerFiles: files }) },
      answerFirst: false,
      arrivedAtMs: deps.now(),
    });
    log(id, `${mixed ? 'mixed_answer' : 'answer'}${files === undefined ? '' : '_with_files'}_waits`);
    const kept = getForeignMessage(id);
    if (kept !== null) loadFiles(kept);
    changed();
    if (!mixed) tell(id, door, payload, WRITER_TEXT.answerFilesWait(ownerNameOf(context.ownerName)));
    return true;
  }

  // ---- what the owner sees ----

  function attachmentsOf(record: ForeignMessageRecord): ToApproveAttachments | null {
    const files = filesOf(record);
    if (files === null) return null;
    const set = deps.files.view(files.key);
    if (set === null) return { state: 'loading' };
    // What an earlier Send already brought does not go again.
    const arrived = record.kind === 'answer' ? record.passedOn?.kept ?? [] : [];
    return { state: 'ready', kept: set.kept.filter(({ name }) => !arrived.includes(name)), left: set.left.map(({ name, why }) => ({ name, why: chatFileWhyText(why) })) };
  }

  function entryOf(record: ForeignMessageRecord): ToApproveEntry {
    const { context } = record;
    const attachments = attachmentsOf(record);
    return {
      id: record.id,
      kind: record.kind,
      service: record.door as DelegationProvider,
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
      thread: context.thread,
      files: context.files,
      ...(attachments === null ? {} : { attachments }),
      repeats: record.repeats,
      arrivedAt: new Date(record.arrivedAtMs).toISOString(),
      target: deps.describeTarget(record.target),
      // An issue's agent posts no answer.
      answerFirst: record.kind === 'message' && record.target.issueId === null && doorOf(record.door)?.postAnswer !== undefined ? record.answerFirst : null,
      answers: record.parentId === null ? null : getForeignMessage(record.parentId)?.text ?? null,
      lastError: record.lastError,
    };
  }

  function decidedOf(record: ForeignMessageRecord): ToApproveDecided {
    return {
      id: record.id,
      kind: record.kind,
      service: record.door as DelegationProvider,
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
    };
  }

  /** Nothing in it changes by itself, so a reader can compare two answers to see whether anything changed. */
  async function feed(): Promise<ToApproveFeed> {
    reopenCutOff();
    return {
      entries: listLiveForeignMessages().map(entryOf),
      decided: listEndedForeignMessages(DECIDED_SHOWN).map(decidedOf),
      othersCanWrite: await deps.othersCanWrite(),
      noticeSeen: getForeignMessageSetting(NOTICE_SEEN) !== null,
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
    if (record.status !== 'waiting') return DECIDED;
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
    const { text, projectKey = null, answerFirst, withFiles = false, withoutFiles = false } = body;
    if (text !== undefined && (typeof text !== 'string' || text.trim() === '' || text.length > TO_APPROVE_TEXT_MAX)) {
      return refuse(400, 'bad-decision', `text must be 1 to ${TO_APPROVE_TEXT_MAX} characters`);
    }
    if (answerFirst !== undefined && typeof answerFirst !== 'boolean') return refuse(400, 'bad-decision', 'answerFirst must be true or false');
    if (typeof withFiles !== 'boolean') return refuse(400, 'bad-decision', 'withFiles must be true or false');
    if (typeof withoutFiles !== 'boolean' || (withoutFiles && (withFiles || record.kind !== 'answer'))) return refuse(400, 'bad-decision', 'withoutFiles is for an answer, and not together with withFiles');
    const { projects } = record.target;
    if (projectKey !== null && !projects.some(({ key }) => key === projectKey)) return refuse(400, 'unknown-project', 'Pick one of the projects in the list.');
    if (projects.length > 0 && projectKey === null) return refuse(400, 'choose-project', 'The message names no project. Pick one, then approve it.');
    const door = doorOf(record.door);
    if (door === null) return refuse(409, 'service-off', `${SERVICE_NAMES[record.door as DelegationProvider]} is not connected to this Overdeck now, so nothing was sent.`);
    const files = filesOf(record);
    if (files !== null && deps.files.view(files.key) === null) {
      loadFiles(record);
      return FILES_LOADING;
    }

    const editedText = text === undefined || text === record.text ? null : text as string;
    const loaded = files === null ? null : deps.files.view(files.key)?.kept.length;
    const hasText = (editedText ?? record.text).trim() !== '';
    // A quoted message is something to send too (PAN-8019).
    if (withFiles && loaded === 0 && !hasText && !record.context.quoted) return NOTHING_TO_SEND;
    // Last of the checks, so a yes that fails for another reason does not count as the first one.
    if (!withFiles && !withoutFiles && loaded) {
      const mark = `${record.revision}:${credentialKey(credential)}`;
      const before = refusedYes.get(id);
      if (!hasText || before?.mark !== mark || deps.now() - before.at > TEXT_ONLY_YES_MS) {
        refusedYes.set(id, { mark, at: deps.now() });
        log(id, 'files_not_shown');
        return filesNotShown(record.context.files, hasText);
      }
    }
    const holds = door.postAnswer !== undefined && (answerFirst ?? record.answerFirst);
    if (!claimForeignMessage(id, record.revision, { editedText, answerFirst: holds, nowMs: deps.now() })) return DECIDED;
    sending.add(id);
    changed();
    try {
      return record.kind === 'answer'
        ? await sendAnswer(record, door, { text: editedText ?? record.text, withFiles })
        : await send(record, door, { text: editedText ?? record.text, projectKey: projectKey as string | null, holds, withFiles });
    } catch (error) {
      return notSent(record, `Not sent: ${messageOf(error)}`);
    } finally {
      sending.delete(id);
      changed();
    }
  }

  async function send(record: ForeignMessageRecord, door: GateDoor<unknown>, as: { text: string; projectKey: string | null; holds: boolean; withFiles: boolean }): Promise<GateResult> {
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
      tell(id, record.door, payload, WRITER_TEXT.declined(owner, null));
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

    if (door.postAnswer !== undefined) setForeignMessageSetting(answerFirstKey(record.door, record.placeKey), as.holds ? '1' : '0');
    const files = filesOf(record);
    if (files !== null) {
      // Before the delivery, which can end before `sent` runs and writes what it knows better.
      const set = (as.withFiles ? deps.files.view(files.key) : null) ?? allLeft(files.refs, as.withFiles ? 'not_loaded' : 'not_approved');
      setForeignMessageFiles(id, { kept: set.kept.map(({ name }) => name), left: set.left.map(({ name, why }) => ({ name, why })) });
    }
    const result = await door.run(
      payload,
      { text: as.text, target: record.target, projectKey: as.projectKey, writer: { id: record.writerId, name: record.writerName }, context: record.context, withFiles: as.withFiles },
      pass('approval', id),
    );
    if (!result.ok) return notSent(record, `Not sent: ${result.reason}`);
    // Else the delivery deletes them, which a tied conversation may take long for.
    if (!as.withFiles || result.nothingStarted !== undefined) forgetFiles(record);
    // Only now: a message that was not sent waits again, and its writer has heard nothing.
    tell(id, record.door, payload, result.nothingStarted ?? WRITER_TEXT.approved(owner));
    return sent(record, result.nothingStarted);
  }

  async function sendAnswer(record: ForeignMessageRecord, door: GateDoor<unknown>, as: { text: string; withFiles: boolean }): Promise<GateResult> {
    if (door.postAnswer === undefined) return notSent(record, 'Not sent: this service takes no answers.');
    const { answerFiles } = record.context;
    if (answerFiles === undefined) {
      await door.postAnswer(record.payload, as.text);
      return sent(record);
    }
    const { kept, left } = deps.files.view(answerFiles.key) ?? { kept: [], left: [] };
    // An earlier try may have brought some of them.
    const arrived = new Set(record.passedOn?.kept);
    const missing = (): string[] => answerFiles.kept.filter((name) => !arrived.has(name));
    const note = (): void => setForeignMessageFiles(record.id, {
      kept: [...arrived],
      left: [...left.filter(({ name }) => !arrived.has(name)), ...missing().filter((name) => !left.some((file) => file.name === name)).map((name) => ({ name, why: 'not_approved' as const }))],
    });
    if (as.withFiles) {
      const trouble = await postFiles(record, door, kept.filter(({ name }) => !arrived.has(name)), (name) => {
        arrived.add(name);
        note();
      });
      if (trouble !== null) {
        const here = arrived.size === 0 ? '' : ` ${arrived.size === 1 ? 'This file' : 'These files'} arrived: ${[...arrived].join(', ')}.`;
        return notSent(record, `Not sent: ${asSentence(trouble)}${here} Press Send to try again, or Send without the files.`);
      }
    }
    try {
      await door.postAnswer(record.payload, withNotSent(as.text, missing()));
    } catch (error) {
      if (arrived.size === 0) throw error;
      log(record.id, 'text_not_sent');
      return notSent(record, missing().length === 0 ? 'The files arrived, but the text did not. Press Send to send the text.' : `Not sent: ${messageOf(error)}`);
    }
    note();
    forgetFiles(record);
    return sent(record);
  }

  /** Posts these files of an answer, as the owner saw them. Null when all of them arrived, else the reason. */
  async function postFiles({ id, door: name, placeKey, payload, context }: ForeignMessageRecord, door: GateDoor<unknown>, files: ChatFileSet['kept'], arrived: (name: string) => void): Promise<string | null> {
    if (files.length === 0) return null;
    if (door.postFiles === undefined) return 'this service takes no files.';
    const loaded: AnswerFile[] = [];
    for (const file of files) {
      const bytes = await deps.files.read(context.answerFiles!.key, file.n);
      if (bytes === null) return `${file.name} is not on this computer any more.`;
      loaded.push({ name: file.name, type: file.type, bytes });
    }
    // Not `AbortSignal.timeout`, which the fake timers of a test do not move.
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(new Error('the files took longer than 2 minutes')), FILES_SEND_MS);
    try {
      await door.postFiles(payload, loaded, {
        signal: late.signal,
        arrived(file) {
          arrived(file);
          setForeignMessageSetting(filesRefusedKey(name, placeKey), '0');
        },
      });
      return null;
    } catch (error) {
      log(id, error instanceof AnswerFilesRefused ? 'files_refused' : 'files_not_sent');
      if (error instanceof AnswerFilesRefused && error.forPlace) setForeignMessageSetting(filesRefusedKey(name, placeKey), String(deps.now()));
      return messageOf(error);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The service refused files in this place in the last 7 days, and none has arrived since. */
  function refusesFiles(door: string, placeKey: string): boolean {
    return deps.now() - Number(getForeignMessageSetting(filesRefusedKey(door, placeKey)) ?? 0) < FILES_REFUSED_MS;
  }

  function sent(record: ForeignMessageRecord, nothingStarted: string | null = null): GateResult {
    endForeignMessage(record.id, record.revision, 'sending', { status: 'sent', reason: nothingStarted, nowMs: deps.now() });
    log(record.id, nothingStarted === null ? 'sent' : 'nothing_started');
    noteOperatorAnswer(`msg:${record.id}`, deps.now());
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
    tell(id, record.door, record.payload, record.kind === 'answer' ? WRITER_TEXT.answerKept(owner) : WRITER_TEXT.declined(owner, reason));
    changed();
    return { status: 200, body: { id, status: 'declined' } };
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
      tell(record.id, record.door, record.payload, record.kind === 'answer' ? WRITER_TEXT.answerKept(owner) : WRITER_TEXT.expired(owner));
    }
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
    admit,
    holdAnswer,
    keepAnswer,
    refusesFiles,
    feed,
    list,
    file,
    approve,
    decline,
    noticeSeen,
    sweep,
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
  log: (line) => console.info(line),
});
