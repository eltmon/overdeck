/**
 * The ties between chat places and conversations, and the messages on their way through one (PAN-7880).
 *
 * A place is a Slack channel or a Google Chat space; a tie connects it to one conversation. A conversation
 * can have several places. The tie keeps the name it was made with (D-7).
 *
 * `enqueue` is the only way to the runner (`chat-tie-runner.ts`), which delivers a message and posts its
 * answer (D-10). It takes a `Passed`, which only the approval gate makes (PAN-7881): a message of the owner,
 * or one that the owner approved. Direct messages never have a tie; the caller does not ask for them.
 *
 * Persistence copies `chat-threads.ts`: directory 0700, a temp file written 0600 then renamed into place,
 * every operation on one promise queue, and memory replaced only after the rename. A file that does not
 * parse, or is not version 1, is moved aside to `<file>.corrupt-<ms>`; any read error but a missing file
 * rejects, so nobody is let in by a file that could not be read. Invalid entries are dropped on read.
 *
 * The files of a message (PAN-7891) wait in `chat-files.ts`. This store forgets them with the text: when the
 * message was sent or ends, when its writer drops it, and when its tie ends. The files that its conversation named
 * for the answer (PAN-8250) go with the tie too; the runner forgets them at every other end.
 *
 * Unlike the thread records this file holds text: a message until it is delivered, and an answer until it
 * is posted. `asked` keeps the first words of a question until then, and `quoted` those of the message it quotes,
 * which is whole until the delivery (PAN-8023). Nothing here logs.
 *
 * `notices` are words of Overdeck for a conversation, such as why a message did not go out (PAN-8465). The runner
 * delivers one when its conversation is free, so it never lands in the turn of a chat message.
 *
 * A message is `owed` while its conversation was asked to send the answer itself (PAN-8503). A message that it then
 * prepares for that thread ends it (`answeredByHand`).
 *
 * A finished message leaves the store. Its tie remembers the id, the thread, the writer's name and id, and the time of the
 * last 50, and no words, so that its conversation can prepare a later message for one of these threads (PAN-8348).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { chatFileRef, chatFileWhyText, type ChatFileFacts, type ChatFileRef, type ChatFileWhy, type ChatQuoteFacts } from '@overdeck/contracts';

import { answerWithFilesKey, getForeignMessageByEvent } from '../../../lib/overdeck/foreign-message-records.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { resolveTiedConversation, type TiedConversation } from '../../../lib/overdeck/conversation-successor.js';
import type { Passed } from './approval-gate.js';
import { chatFileKey, type ChatFiles, type LeftChatFile } from './chat-files.js';
import { REQUEST_MAX_CHARS } from './chat-request.js';
import { firstWords, isTieLine, isToldLine, type QuotedWords, type TieLine, type ToldLine } from './chat-tie-text.js';
import type { IntegrationInstalls } from './integration-installs.js';

export const CHAT_TIES_FILENAME = 'integrations/chat-ties.json';
/** How many messages of one tie can wait. */
export const TIE_WAITING_MAX = 20;
/** How many answers of a place say how to answer, at most (PAN-8019). */
export const TIE_HINTED_ANSWERS_MAX = 3;

/** How many finished messages a tie remembers. */
export const EARLIER_MAX = 50;

const PROVIDERS = ['slack', 'google-chat'] as const;
const STATES = ['waiting', 'sending', 'sent', 'owed', 'answered'] as const;

export type ChatTieProvider = (typeof PROVIDERS)[number];

/** A channel or space of one installation. */
export interface TiePlace {
  readonly provider: ChatTieProvider;
  readonly installationId: string;
  readonly place: string;
}

/** A message that its conversation has read, without its words (PAN-8348). */
export interface EarlierMessage {
  readonly id: string;
  readonly thread: string;
  /** Null for the owner. */
  readonly writer: string | null;
  /** The provider's id of the writer (PAN-8410). Absent for the owner, and for a message from before that. */
  readonly writerId?: string;
  readonly at: number;
}

export interface ChatTie extends TiePlace {
  readonly id: string;
  readonly placeLabel: string;
  /** The name of the conversation the tie was made with; `resolveTiedConversation` says what it means now. */
  readonly conversation: string;
  /** The first line of the tie was posted. */
  readonly introduced: boolean;
  readonly createdAt: number;
  /** The people whose mention came from the place since the tie was made; absent: nobody's. */
  readonly mentioned?: readonly string[];
  /** How many answers said how to answer. */
  readonly hinted?: number;
  /** The finished messages, newest last; absent: none. */
  readonly recent?: readonly EarlierMessage[];
}

export interface TiedMessage extends ChatFileFacts {
  /** Also the marker that finds the message in the transcript. */
  readonly id: string;
  readonly tieId: string;
  readonly eventId: string;
  readonly thread: string | null;
  /** `automatic`: a countdown let the message through, and the owner may not have read it. */
  readonly writer: { readonly id: string; readonly name: string; readonly owner: boolean; readonly automatic?: true };
  /** The entry in "To approve" that let it through; absent for a message of the owner. */
  readonly entryId?: string;
  /** Empty from `sent` on. */
  readonly text: string;
  /**
   * The first words of a message that opened its thread. With them its end (`answer` or `closing`) is posted in
   * the place itself, and without them in the thread (PAN-7990 D-2).
   */
  readonly asked?: string;
  /** It quoted another message, which was not passed on. */
  readonly quote: boolean;
  /** The message it quoted, when that goes along. From `sent` on only the first words, for the line above the answer. */
  readonly quoted?: QuotedWords;
  /** Every file it came with. `fileRefs` loads them, and is gone from `sent` on. */
  readonly files: number;
  /** The files that were not passed on; absent until that is known, and when the service named none. */
  readonly left?: readonly LeftChatFile[];
  /**
   * `sending`: written before the delivery, so a restart never sends it again. `owed`: the conversation was asked
   * to send the answer itself. `answered`: only the post of `answer` or `closing` is left. The last two block nothing.
   */
  readonly state: (typeof STATES)[number];
  readonly at: number;
  /** The conversation it was delivered to. */
  readonly conversation: string | null;
  /** When the delivery began. */
  readonly sentAt: number | null;
  /** The lines that its thread has heard. */
  readonly told: readonly ToldLine[];
  /** Deliveries that certainly did not arrive. */
  readonly attempts: number;
  readonly answer: string | null;
  /** The line that ends a message without an answer. */
  readonly closing: TieLine | null;
  /** Its conversation named files for the answer (`chat-answer-files.ts`), also when all of them were refused. */
  readonly attached?: true;
  /** Its conversation prepared a message for its thread before the turn ended. */
  readonly sentByHand?: true;
  /** Its conversation was reminded once to send the answer. */
  readonly reminded?: true;
}

/** A conversation that a place is tied to now, and the message of the place that it works on (PAN-8481). */
export interface TiedWork {
  /** The name it has now, after `/clear` and handoffs. */
  readonly conversation: string;
  readonly installationId: string;
  readonly place: string;
  readonly tieId: string;
  /** Null while it works on no message of the place. */
  readonly messageId: string | null;
  /** The thread of that message. */
  readonly thread: string | null;
}

/** What a person wrote in a tied place. */
export interface TieSaid extends ChatFileFacts, ChatQuoteFacts {
  readonly thread: string | null;
  readonly eventId: string;
  /** The provider's id of the person. */
  readonly requester: string;
  /** Null: the name in the installation counts. */
  readonly name: string | null;
  readonly text: string;
  /** The writer's own words, when the message opened its thread and the answer belongs in the place itself. */
  readonly asked?: string;
  readonly files: number;
  /** The owner's yes was for the text alone, so there is nothing to load. */
  readonly left?: readonly LeftChatFile[];
  readonly passed: Passed;
}

/** Words of Overdeck that wait for their conversation (PAN-8465). */
export interface ChatNotice {
  readonly id: string;
  readonly conversation: string;
  readonly text: string;
  readonly at: number;
  /** Deliveries that certainly did not arrive. */
  readonly attempts: number;
  /** The id of the message whose answer the words ask for. */
  readonly about?: string;
}

interface ChatTiesFile {
  readonly v: 1;
  /** Absent: none. */
  readonly notices?: readonly ChatNotice[];
  readonly ties: readonly ChatTie[];
  /** In the order of their arrival. */
  readonly messages: readonly TiedMessage[];
}

const EMPTY: ChatTiesFile = { v: 1, ties: [], messages: [] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return (options as readonly unknown[]).includes(value);
}

/** A wrong one is dropped: it costs the thread of one message. */
function earlierFrom(value: unknown): readonly EarlierMessage[] {
  if (!isObject(value)) return [];
  const { id, thread, writer, writerId, at } = value;
  return isText(id) && isText(thread) && (writer === null || typeof writer === 'string') && isNumber(at) ? [{ id, thread, writer, ...(isText(writerId) ? { writerId } : {}), at }] : [];
}

/** Null for a message without a thread, and for one that no conversation has read. */
function earlierOf({ id, thread, writer, at, conversation }: TiedMessage): EarlierMessage | null {
  return thread === null || conversation === null ? null : { id, thread, ...(writer.owner ? { writer: null } : { writer: writer.name, writerId: writer.id }), at };
}

/** Built anew, so no unknown field is kept; null when a field is wrong. */
function tieOf(value: unknown): ChatTie | null {
  if (!isObject(value)) return null;
  const { id, provider, installationId, place, placeLabel, conversation, introduced, createdAt, mentioned, hinted, recent } = value;
  if (!isText(id) || !isOneOf(PROVIDERS, provider) || !isText(installationId) || !isText(place) || typeof placeLabel !== 'string') return null;
  if (!isText(conversation) || typeof introduced !== 'boolean' || !isNumber(createdAt)) return null;
  // A wrong one of these costs a line of help, not the tie.
  const known = Array.isArray(mentioned) && mentioned.every(isText) ? { mentioned } : {};
  const earlier = Array.isArray(recent) ? recent.flatMap(earlierFrom) : [];
  return { id, provider, installationId, place, placeLabel, conversation, introduced, createdAt, ...known, ...(isNumber(hinted) ? { hinted } : {}), ...(earlier.length === 0 ? {} : { recent: earlier }) };
}

/** Undefined for a field that is not there, null for one that is wrong. */
function refsOf(value: unknown): readonly ChatFileRef[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(isObject)) return null;
  return value.map(({ name, type, size, ref, why }) => chatFileRef({ name, type, size, ref, ...(why === 'drive' || why === 'external' ? { why } : {}) }));
}

function leftOf(value: unknown): readonly LeftChatFile[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const isLeft = (file: unknown): boolean => isObject(file) && isText(file['name']) && typeof chatFileWhyText(file['why'] as ChatFileWhy) === 'string';
  return value.every(isLeft) ? value.map(({ name, why }: LeftChatFile) => ({ name, why })) : null;
}

/** Undefined also for one that is wrong: the message itself is still good. */
function quotedOf(value: unknown): QuotedWords | undefined {
  if (!isObject(value)) return undefined;
  const { text, writer } = value;
  return isText(text) && isTextOrNull(writer) ? { text, writer } : undefined;
}

function messageOf(value: unknown): TiedMessage | null {
  if (!isObject(value) || !isObject(value['writer'])) return null;
  const { id, tieId, eventId, thread, entryId, text, asked, quote, quotedText, files, state, at, conversation, sentAt, told, attempts, answer, closing } = value;
  const { id: writerId, name, owner, automatic } = value['writer'];
  if (!isText(id) || !isText(tieId) || !isText(eventId) || !isTextOrNull(thread) || !isText(writerId) || typeof name !== 'string' || typeof owner !== 'boolean') return null;
  if (!(entryId === undefined || isText(entryId)) || !(asked === undefined || typeof asked === 'string')) return null;
  if (typeof text !== 'string' || typeof quote !== 'boolean' || !isNumber(files) || !isOneOf(STATES, state) || !isNumber(at)) return null;
  if (!isTextOrNull(conversation) || !(sentAt === null || isNumber(sentAt)) || !Array.isArray(told) || !isNumber(attempts)) return null;
  if (!isTextOrNull(answer) || !(closing === null || isTieLine(closing))) return null;
  const fileRefs = refsOf(value['fileRefs']);
  const left = leftOf(value['left']);
  // `quotedText`: a message that waits since PAN-8019, before the writer was kept.
  const quoted = quotedOf(value['quoted']) ?? quotedOf({ text: quotedText, writer: null });
  if (fileRefs === null || left === null) return null;
  // Nothing could be done with it: no conversation to read, or nothing to post.
  if ((state === 'sending' || state === 'sent' || state === 'owed') && (conversation === null || sentAt === null)) return null;
  if (state === 'answered' && answer === null && closing === null) return null;
  return { id, tieId, eventId, thread, writer: { id: writerId, name, owner, ...(automatic === true ? { automatic } : {}) }, ...(entryId === undefined ? {} : { entryId }), text, ...(asked === undefined ? {} : { asked }), quote, ...(quoted === undefined ? {} : { quoted }), files, ...(fileRefs === undefined ? {} : { fileRefs }), ...(left === undefined ? {} : { left }), state, at, conversation, sentAt, told: told.filter(isToldLine), attempts, answer, closing, ...(value['attached'] === true ? { attached: true as const } : {}), ...(value['sentByHand'] === true ? { sentByHand: true as const } : {}), ...(value['reminded'] === true ? { reminded: true as const } : {}) };
}

function noticeOf(value: unknown): readonly ChatNotice[] {
  if (!isObject(value)) return [];
  const { id, conversation, text, at, attempts, about } = value;
  return isText(id) && isText(conversation) && isText(text) && isNumber(at) && isNumber(attempts) ? [{ id, conversation, text, at, attempts, ...(isText(about) ? { about } : {}) }] : [];
}

/** The parsed file, or null when it is not a version-1 file. */
function fileOf(value: unknown): ChatTiesFile | null {
  if (!isObject(value) || value['v'] !== 1 || !Array.isArray(value['ties']) || !Array.isArray(value['messages'])) return null;
  const ties: ChatTie[] = [];
  for (const raw of value['ties']) {
    const tie = tieOf(raw);
    if (tie !== null && !ties.some((other) => isAt(other, tie))) ties.push(tie);
  }
  const messages = value['messages'].flatMap((raw) => messageOf(raw) ?? []);
  const notices = Array.isArray(value['notices']) ? value['notices'].flatMap(noticeOf) : [];
  return { v: 1, ties, messages: messages.filter(({ tieId }) => ties.some(({ id }) => id === tieId)), ...(notices.length === 0 ? {} : { notices }) };
}

function isAt(tie: TiePlace, { provider, installationId, place }: TiePlace): boolean {
  return tie.provider === provider && tie.installationId === installationId && tie.place === place;
}

/** The file and its one queue. */
export class ChatTieStore {
  private state: ChatTiesFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), CHAT_TIES_FILENAME)) {}

  read(): Promise<ChatTiesFile> {
    return this.enqueue(() => this.load());
  }

  /** One atomic read-change-write; `change` returns null to leave everything as it is (no write). */
  update(change: (file: ChatTiesFile) => ChatTiesFile | null): Promise<void> {
    return this.enqueue(async () => {
      const next = change(await this.load());
      if (next === null) return;
      await this.write(next);
      this.state = next;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<ChatTiesFile> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = EMPTY;
      return EMPTY;
    }
    let parsed: ChatTiesFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[chat-ties] the connected chat places were unreadable; moved them to ${aside} and started empty`);
      parsed = EMPTY;
    }
    this.state = parsed;
    return parsed;
  }

  private async write(file: ChatTiesFile): Promise<void> {
    const path = this.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}

export interface ChatTiesDeps {
  readonly store: ChatTieStore;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readonly files: Pick<ChatFiles, 'forget'>;
  /** A message waits: the runner has work. */
  queued(): void;
  now(): number;
  newId(): string;
}

/** What ended with a tie. */
export interface EndedTie {
  readonly tie: ChatTie;
  readonly messages: readonly TiedMessage[];
}

export type ConnectResult =
  /** `replaced` is the tie that made room, with the messages that get no answer. */
  | { readonly kind: 'connected'; readonly tie: ChatTie; readonly replaced: EndedTie | null }
  | { readonly kind: 'place_tied'; readonly tie: ChatTie };

export class ChatTies {
  constructor(private readonly deps: ChatTiesDeps) {}

  // ---- the ties ----

  async at(place: TiePlace): Promise<ChatTie | null> {
    return (await this.deps.store.read()).ties.find((tie) => isAt(tie, place)) ?? null;
  }

  async all(): Promise<readonly ChatTie[]> {
    return (await this.deps.store.read()).ties;
  }

  /**
   * D-14: another conversation takes the place only with `replace`. The same one keeps the tie with its
   * messages; `isSame` knows the names that mean it now, for example the one before a `/clear`.
   */
  async connect(
    { provider, installationId, place, placeLabel, conversation }: TiePlace & Pick<ChatTie, 'placeLabel' | 'conversation'>,
    replace = false,
    isSame: (name: string) => boolean = (name) => name === conversation,
  ): Promise<ConnectResult> {
    let result: ConnectResult | null = null;
    await this.deps.store.update((file) => {
      const current = file.ties.find((tie) => isAt(tie, { provider, installationId, place })) ?? null;
      if (current !== null && isSame(current.conversation)) {
        const tie = { ...current, placeLabel, conversation };
        result = { kind: 'connected', tie, replaced: null };
        return { ...file, ties: file.ties.map((other) => (other.id === tie.id ? tie : other)) };
      }
      if (current !== null && !replace) {
        result = { kind: 'place_tied', tie: current };
        return null;
      }
      const tie: ChatTie = { id: this.deps.newId(), provider, installationId, place, placeLabel, conversation, introduced: false, createdAt: this.deps.now() };
      const { rest, ended } = without(file, current?.id ?? null);
      result = { kind: 'connected', tie, replaced: ended };
      return { ...rest, ties: [...rest.ties, tie] };
    });
    const { replaced } = result! as Extract<ConnectResult, { kind: 'connected' }>;
    if (replaced) {
      this.forgetFiles(replaced.tie, replaced.messages);
      this.forgetAnswerFiles(replaced);
    }
    return result!;
  }

  /** Removes the tie and its messages in one write; null when there is none. */
  async end(tieId: string): Promise<EndedTie | null> {
    let result: EndedTie | null = null;
    await this.deps.store.update((file) => {
      const { rest, ended } = without(file, tieId);
      result = ended;
      return ended === null ? null : rest;
    });
    const over = result as EndedTie | null;
    if (over !== null) {
      this.forgetFiles(over.tie, over.messages);
      this.forgetAnswerFiles(over);
    }
    return over;
  }

  /** What a load that still runs brings is deleted too, and nobody has to wait for that. */
  private forgetFiles(tie: TiePlace, messages: readonly TiedMessage[]): void {
    const forget = (key: string): void => void this.deps.files.forget(key).catch(() => undefined);
    for (const message of messages) if (message.fileRefs !== undefined) forget(fileKeyOf(tie, message));
  }

  /** The files that were named for an answer that nobody gets now. One that waits in "To approve" belongs to the gate. */
  private forgetAnswerFiles({ tie, messages }: EndedTie): void {
    for (const { id, attached } of messages) {
      if (attached && getForeignMessageByEvent(answerWithFilesKey(id)) === null) void this.deps.files.forget(answerFileKey(tie, id)).catch(() => undefined);
    }
  }

  // ---- who knows how to mention (PAN-8019) ----

  /** A message of this person came from the place, so they can mention Overdeck. */
  async mentioned(place: TiePlace, personId: string): Promise<void> {
    await this.deps.store.update((file) => {
      const tie = file.ties.find((candidate) => isAt(candidate, place));
      if (tie === undefined || tie.mentioned?.includes(personId)) return null;
      const next = { ...tie, mentioned: [...(tie.mentioned ?? []), personId] };
      return { ...file, ties: file.ties.map((other) => (other === tie ? next : other)) };
    });
  }

  /** Whether the next answer says how to answer: somebody else may write there and has not yet, at most three times. */
  async needsHint(tieId: string): Promise<boolean> {
    const tie = (await this.all()).find(({ id }) => id === tieId);
    if (tie === undefined || (tie.hinted ?? 0) >= TIE_HINTED_ANSWERS_MAX) return false;
    const install = await this.deps.installs.get(tie.provider, tie.installationId).catch(() => null);
    return install === null || install.allowlist.some(({ id }) => id !== install.installer.id && !tie.mentioned?.includes(id));
  }

  /** An answer of the tie said how to answer. */
  async hinted(tieId: string): Promise<void> {
    await this.deps.store.update((file) => ({ ...file, ties: file.ties.map((tie) => (tie.id === tieId ? { ...tie, hinted: (tie.hinted ?? 0) + 1 } : tie)) }));
  }

  // ---- the way in ----

  /**
   * Hands a message to the runner. It resolves after the write, and throws when that fails, so that the event
   * comes again. The same event waits once, with the text that the owner approved last.
   */
  async enqueue(place: TiePlace, { thread, eventId, requester, name: known, text: said, asked, quote, files, fileRefs, left, passed }: TieSaid): Promise<'queued' | 'full' | 'untied'> {
    const { deps } = this;
    if (passed.by !== 'owner' && passed.by !== 'approval') throw new Error('this message has to wait for the owner');
    const install = known === null ? await deps.installs.get(place.provider, place.installationId).catch(() => null) : null;
    const name = known ?? [install?.installer, ...(install?.allowlist ?? [])].find((person) => person?.id === requester)?.name ?? requester;
    const text = said.slice(0, REQUEST_MAX_CHARS);
    let result: 'queued' | 'full' | 'untied' = 'untied';
    await deps.store.update((file) => {
      const tie = file.ties.find((candidate) => isAt(candidate, place));
      if (tie === undefined) return null;
      const mine = file.messages.filter(({ tieId }) => tieId === tie.id);
      result = 'queued';
      const before = mine.find((message) => message.eventId === eventId);
      if (before !== undefined) {
        if (before.state !== 'waiting' || before.text === text) return null;
        return { ...file, messages: file.messages.map((other) => (other === before ? { ...before, text } : other)) };
      }
      if (mine.filter(({ state }) => state === 'waiting').length >= TIE_WAITING_MAX) {
        result = 'full';
        return null;
      }
      const message: TiedMessage = {
        id: deps.newId(), tieId: tie.id, eventId, thread, writer: { id: requester, name, owner: passed.by === 'owner', ...(passed.automatic ? { automatic: true } : {}) },
        ...(passed.entryId === undefined ? {} : { entryId: passed.entryId }), text, ...(asked === undefined ? {} : { asked: firstWords(asked) }),
        quote: quote?.text === null, ...(typeof quote?.text === 'string' ? { quoted: { text: quote.text, writer: quote.writer } } : {}), files,
        ...(fileRefs === undefined ? {} : { fileRefs }), ...(left === undefined ? {} : { left }), state: 'waiting', at: deps.now(),
        conversation: null, sentAt: null, told: [], attempts: 0, answer: null, closing: null,
      };
      return { ...file, messages: [...file.messages, message] };
    });
    if ((result as string) === 'queued') deps.queued();
    return result;
  }

  /** "stop": forgets the messages of this person that still wait in the thread. Says how many there were. */
  async drop(place: TiePlace, thread: string | null, writerId: string): Promise<number> {
    let dropped: readonly TiedMessage[] = [];
    await this.deps.store.update((file) => {
      const tie = file.ties.find((candidate) => isAt(candidate, place));
      dropped = file.messages.filter((message) => message.tieId === tie?.id && message.state === 'waiting' && message.thread === thread && message.writer.id === writerId);
      return dropped.length === 0 ? null : { ...file, messages: file.messages.filter((message) => !dropped.includes(message)) };
    });
    this.forgetFiles(place, dropped);
    return dropped.length;
  }

  // ---- what the runner needs ----

  /** Every message with its tie, oldest first. */
  async messages(): Promise<readonly { readonly message: TiedMessage; readonly tie: ChatTie }[]> {
    const { ties, messages } = await this.deps.store.read();
    return messages.flatMap((message) => {
      const tie = ties.find(({ id }) => id === message.tieId);
      return tie === undefined ? [] : [{ message, tie }];
    });
  }

  /** What the questions of the tied conversations need: one entry for each tie whose conversation is still there. */
  async tiedWork(provider: ChatTieProvider, resolve: (name: string) => TiedConversation = resolveTiedConversation): Promise<readonly TiedWork[]> {
    const { ties, messages } = await this.deps.store.read();
    return ties.filter((tie) => tie.provider === provider).flatMap(({ id: tieId, installationId, place, conversation: name }) => {
      const resolved = resolve(name);
      if (resolved.kind !== 'ok') return [];
      const conversation = resolved.conversation.name;
      const message = messages.find((candidate) => candidate.tieId === tieId && candidate.state === 'sent' && candidate.conversation === conversation);
      return [{ conversation, installationId, place, tieId, messageId: message?.id ?? null, thread: message?.thread ?? null }];
    });
  }

  /** The changed message; null when it is gone, or no longer in the state `from`. */
  async change(message: Pick<TiedMessage, 'id' | 'state'>, change: Partial<Omit<TiedMessage, 'id' | 'tieId'>>): Promise<TiedMessage | null> {
    let changed: TiedMessage | null = null;
    let over: { readonly tie: ChatTie; readonly message: TiedMessage } | null = null;
    await this.deps.store.update((file) => {
      const current = file.messages.find(({ id }) => id === message.id);
      if (current === undefined || current.state !== message.state) return null;
      const isOver = change.state === 'sent' || change.state === 'answered';
      const tie = file.ties.find(({ id }) => id === current.tieId);
      if (isOver && tie !== undefined) over = { tie, message: current };
      const { fileRefs, quoted, ...rest } = current;
      const next: TiedMessage = {
        ...rest, ...(isOver || fileRefs === undefined ? {} : { fileRefs }),
        ...(quoted === undefined ? {} : { quoted: isOver ? { ...quoted, text: firstWords(quoted.text) } : quoted }), ...change,
      };
      changed = next;
      return { ...file, messages: file.messages.map((other) => (other.id === next.id ? next : other)) };
    });
    const done = over as { readonly tie: ChatTie; readonly message: TiedMessage } | null;
    if (done !== null) this.forgetFiles(done.tie, [done.message]);
    return changed;
  }

  /** The message is finished. Its tie remembers the thread in the same write. */
  async remove(messageId: string): Promise<void> {
    await this.deps.store.update((file) => {
      const over = file.messages.find(({ id }) => id === messageId);
      return over === undefined ? null : finished(file, [over]);
    });
  }

  /**
   * A message that the conversation prepared for the tie went out, or waits for the owner (PAN-8503). It answers the
   * messages of its thread; one that starts a new message answers the oldest one that is owed. An owed message is
   * over, and one that the conversation still works on needs no line about a missing answer.
   */
  async answeredByHand(tieId: string, thread: string | null): Promise<void> {
    await this.deps.store.update((file) => {
      const mine = file.messages.filter((message) => message.tieId === tieId);
      const owed = mine.filter((message) => message.state === 'owed');
      const over = thread === null ? owed.slice(0, 1) : owed.filter((message) => message.thread === thread);
      const working = thread === null ? [] : mine.filter((message) => (message.state === 'sending' || message.state === 'sent') && message.thread === thread);
      if (over.length === 0 && working.length === 0) return null;
      const next = finished(file, over);
      return {
        ...next,
        messages: next.messages.map((message) => (working.includes(message) ? { ...message, sentByHand: true as const } : message)),
        ...(next.notices === undefined ? {} : { notices: next.notices.filter(({ about }) => !over.some(({ id }) => id === about)) }),
      };
    });
  }

  // ---- words for a conversation (PAN-8465) ----

  /** Keeps words for the runner to hand to the conversation. The same words for it wait once. */
  async notify(conversation: string, text: string, about?: string): Promise<void> {
    await this.deps.store.update((file) => {
      const notices = file.notices ?? [];
      if (notices.some((notice) => notice.conversation === conversation && notice.text === text)) return null;
      return { ...file, notices: [...notices, { id: this.deps.newId(), conversation, text, at: this.deps.now(), attempts: 0, ...(about === undefined ? {} : { about }) }] };
    });
    this.deps.queued();
  }

  async notices(): Promise<readonly ChatNotice[]> {
    return (await this.deps.store.read()).notices ?? [];
  }

  async dropNotice(id: string): Promise<void> {
    await this.deps.store.update((file) => ({ ...file, notices: (file.notices ?? []).filter((notice) => notice.id !== id) }));
  }

  /** Takes back the words that ask for the answer to a message. */
  async dropNoticesAbout(messageId: string): Promise<void> {
    await this.deps.store.update((file) => {
      const notices = file.notices ?? [];
      const rest = notices.filter(({ about }) => about !== messageId);
      return rest.length === notices.length ? null : { ...file, notices: rest };
    });
  }

  /** One that certainly did not arrive waits again. */
  async keepNotice(notice: ChatNotice): Promise<void> {
    await this.deps.store.update((file) => ({ ...file, notices: [...(file.notices ?? []), notice] }));
  }

  // ---- what a prepared message needs (PAN-8348) ----

  /** The thread of a message that a conversation has read, with its tie. Its turn may still run, so the store comes first. */
  async earlier(messageId: string): Promise<{ readonly tie: ChatTie; readonly message: EarlierMessage } | null> {
    const { ties, messages } = await this.deps.store.read();
    const current = messages.find(({ id }) => id === messageId);
    for (const tie of ties) {
      const message = current?.tieId === tie.id ? earlierOf(current) : tie.recent?.find(({ id }) => id === messageId);
      if (message) return { tie, message };
    }
    return null;
  }

  /** The person who connected the service; null when that is not known now. */
  async owner({ provider, installationId }: TiePlace): Promise<{ readonly id: string; readonly name: string } | null> {
    const install = await this.deps.installs.get(provider, installationId).catch(() => null);
    return install === null ? null : { id: install.installer.id, name: install.installer.name };
  }

  async introduced(tieId: string): Promise<void> {
    await this.deps.store.update((file) => ({ ...file, ties: file.ties.map((tie) => (tie.id === tieId ? { ...tie, introduced: true } : tie)) }));
  }
}

/** The file set of a message, which the approval gate may have loaded already. */
export function fileKeyOf({ provider, installationId }: TiePlace, { eventId }: Pick<TiedMessage, 'eventId'>): string {
  return chatFileKey(provider, installationId, eventId);
}

/** The files that the conversation names for its answer to the message (PAN-8250). */
export function answerFileKey({ provider, installationId }: Pick<TiePlace, 'provider' | 'installationId'>, messageId: string): string {
  return chatFileKey(provider, installationId, `answer:${messageId}`);
}

/** The file without finished messages, whose ties remember their threads. */
function finished(file: ChatTiesFile, over: readonly TiedMessage[]): ChatTiesFile {
  const ties = file.ties.map((tie) => {
    const earlier = over.flatMap((message) => (message.tieId === tie.id ? (earlierOf(message) ?? []) : []));
    return earlier.length === 0 ? tie : { ...tie, recent: [...(tie.recent ?? []), ...earlier].slice(-EARLIER_MAX) };
  });
  return { ...file, ties, messages: file.messages.filter((message) => !over.includes(message)) };
}

function without(file: ChatTiesFile, tieId: string | null): { readonly rest: ChatTiesFile; readonly ended: EndedTie | null } {
  const tie = file.ties.find(({ id }) => id === tieId);
  if (tie === undefined) return { rest: file, ended: null };
  return {
    rest: { ...file, ties: file.ties.filter((other) => other !== tie), messages: file.messages.filter((message) => message.tieId !== tie.id) },
    ended: { tie, messages: file.messages.filter((message) => message.tieId === tie.id) },
  };
}
