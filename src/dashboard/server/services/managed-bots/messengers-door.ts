/**
 * PAN-8195: what Telegram, Discord, Feishu, Lark and Messages share between the service and the named bots. See docs/managed-bots/messengers.md.
 *
 * An adapter reads its service and hands each message to `receive`. From there on a message goes the way of every other chat:
 *
 * 1. Only people on the list of the connection are heard (`mayWrite`). Anybody else gets no answer at all, so that a bot in a public
 *    group says nothing to strangers. Being on the list gives access to no named bot.
 * 2. The approval gate: what somebody other than the operator wrote waits in "To approve" before a model reads it.
 * 3. `routes-thread.ts` says for which named bot it is, and whether this person may ask it now. Nothing here starts an issue, a
 *    conversation or an agent, and nothing that is written there settles a step that waits for the operator.
 *
 * `receive` resolves when the message is stored, and rejects when it has to come again. Files and texts follow on a chain for each
 * thread.
 *
 * A message belongs to the connection that it came through (`connectedAtMs`). One that waited for the operator while the bot was
 * disconnected and connected again is over, also when the same person is on the list again. The same holds for what goes out: each
 * part of an answer asks again whether the connection it was made for is still there. A new token keeps the connection.
 *
 * While a message goes its normal way the chat gets nothing but the answer. The line that it waits is deleted when it goes on, where
 * the adapter has `remove` (PAN-8484).
 *
 * Going out, no service can be asked whether a post arrived. So each part is stored as `sending` before it goes, and a part
 * without an answer is never sent again by itself: a post with the same id is never made twice, and the delivery says `unknown`.
 *
 * A log line has the service, the id of an event and a fixed word.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { type ChatFileFacts, type ChatFileRef, type ChatQuoteFacts, MANAGED_BOT_CHAT_MAX_FILES, type ManagedBotMac, type ManagedBotMessengerProvider, type MessageTarget } from '@overdeck/contracts';

import {
  beginManagedBotMessengerPost,
  getManagedBotMessenger,
  listManagedBotMessengerPeople,
  type ManagedBotMessengerRef,
  setManagedBotMessengerRoot,
  settleManagedBotMessengerPost,
} from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { type AccountFacts, type ApprovalGate, type ApprovedMessage, type GateDoor, isPassed, NO_MODEL, type Passed, type RunResult, type WrittenMessage } from '../approval-gate.js';
import { approvedWriter } from '../approved-writer.js';
import { allLeft, chatFileKey, type ChatFileLoader, chatFileRefs, type ChatFiles, firstFiles, hasLoadableFile, NO_CHAT_FILES } from '../chat-files.js';
import { type ChatReactions, chatReactions, type ReactionStep, type ReactionTarget } from '../chat-reactions.js';
import { approvedQuote, botRequest, CHAT_TEXT, leftOutLine, waitingQuote, type ChatName } from '../chat-request.js';
import { type ChatRoomPort, makeChatRooms } from '../chat-rooms.js';
import { noteChatForRules } from '../chat-rule-events.js';
import { type ChatStatusLines, type ChatStatusPost, showGateStatus } from '../chat-status-line.js';
import { type ChatThreadRecord, ChatThreadStore, emptyChatRecord } from '../chat-threads.js';
import { DeliveryQueue } from '../delegation-agents.js';
import { asOutsideRequest } from '../outside-request.js';
import type { ManagedBotIncomingEvent } from './automation-event-port.js';
import { changedSinceCard, type ManagedBotRouteMatch, type ManagedBotRoutePort, type ManagedBotRouteRefusal, targetOfManagedBot } from './routes-port.js';

/** A message that is older than this when Overdeck gets it starts nothing. */
export const MESSENGER_STALE_MS = 30 * 60_000;

/** Where a post goes, in the ids of the service. */
export interface MessengerAddress {
  readonly chat: string;
  /** The topic of a Telegram chat; null for none. */
  readonly topic: string | null;
  /** The message that the post answers; null where the whole chat is the thread. */
  readonly replyTo: string | null;
}

export interface MessengerRoom {
  readonly place: string;
  readonly thread: string;
  readonly isDirect: boolean;
  readonly to: MessengerAddress;
}

/** One message, as the service itself names its parts. Plain data: it is kept while it waits for the operator. */
export interface MessengerMessage extends MessengerRoom, ChatFileFacts, ChatQuoteFacts {
  readonly provider: ManagedBotMessengerProvider;
  readonly installationId: string;
  /** The same for every time the service brings it. */
  readonly eventId: string;
  readonly sentAtMs: number;
  readonly person: { readonly id: string; readonly label: string };
  readonly placeLabel: string;
  /** The server of Discord; null elsewhere. */
  readonly server: string | null;
  /** The words of the person, without the mention of the bot. */
  readonly words: string;
  /** A reply in a thread that does not mention the bot. */
  readonly isReply: boolean;
  /** When the bot was connected that brought it. The door writes it down. */
  readonly connectedAtMs?: number;
}

/** - `unsure`: it may have been taken. All the others: nothing was. Fixed messages only, and never a cause: a request has the token in it. */
export type MessengerErrorCode = 'offline' | 'rate_limited' | 'unsure' | 'unauthorized' | 'other-receiver' | 'webhook-set' | 'account-changed' | 'missing-permission' | 'unsupported-host' | 'too-large' | 'refused';

export class MessengerError extends Error {
  constructor(readonly code: MessengerErrorCode, message: string, readonly retryAfterMs: number | null = null) {
    super(message);
    this.name = 'MessengerError';
  }
}

/** It works only on a Mac. `macs`: the linked machines that are one. */
export class MessengerHostError extends MessengerError {
  constructor(message: string, readonly macs: readonly ManagedBotMac[]) {
    super('unsupported-host', message);
  }
}

/** What an adapter can do at its service. Every call rejects with a `MessengerError`. */
export interface MessengerApi {
  /** The parts of an answer in the size of the service. */
  split(markdown: string): readonly string[];
  /** Resolves with the id of the message. */
  send(ref: ManagedBotMessengerRef, to: MessengerAddress, part: string): Promise<string>;
  sendFile(ref: ManagedBotMessengerRef, to: MessengerAddress, file: { readonly name: string; readonly bytes: Buffer; readonly words: string }, signal: AbortSignal): Promise<string>;
  /** Deletes a message of the bot. Absent: the service cannot. */
  remove?(ref: ManagedBotMessengerRef, to: MessengerAddress, messageId: string): Promise<void>;
  loadFile(ref: ManagedBotMessengerRef, file: ChatFileRef): ReturnType<ChatFileLoader>;
  /** Puts 👀 or 👍 on the message of a person (PAN-8485). Without it the service shows nothing. */
  react?(ref: ManagedBotMessengerRef, target: ReactionTarget, step: ReactionStep): Promise<void>;
  /** The service was not reached lately, and the next try is not due. */
  isResting(): boolean;
  /** The words without a secret and without anything that notifies people. */
  safe(text: string): string;
}

export interface MessengerThreadRecord extends ChatThreadRecord, MessengerRoom {
  readonly placeLabel: string;
  /** The connection of its last message (`MessengerMessage.connectedAtMs`); null in a file from before PAN-8405. */
  readonly connectedAtMs: number | null;
}

/** A place to post to, and the connection for which the post is made. Without one it is the connection of the moment. */
type PostRoom = MessengerRoom & { readonly installationId: string; readonly connectedAtMs?: number | null };
/** One connection of a bot. `connectedAtMs` is null when there never was one. */
interface Connection {
  readonly ref: ManagedBotMessengerRef;
  readonly connectedAtMs: number | null;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

const roomKeyOf = ({ installationId, place, thread, isDirect }: Pick<MessengerMessage, 'installationId' | 'place' | 'thread' | 'isDirect'>): string => `${installationId}|${isDirect ? 'dm' : 'group'}|${place}|${thread}`;

export class MessengerThreadStore extends ChatThreadStore<MessengerThreadRecord> {
  constructor(provider: ManagedBotMessengerProvider, path: () => string = () => join(getOverdeckHome(), 'integrations', `${provider}-threads.json`)) {
    super({
      path,
      logTag: `${provider}-bot`,
      read(shared, { place, thread, isDirect, to, placeLabel, connectedAtMs }) {
        const { chat, topic, replyTo } = (typeof to === 'object' && to !== null ? to : {}) as Record<string, unknown>;
        if (!isText(place) || typeof thread !== 'string' || typeof isDirect !== 'boolean' || !isText(placeLabel) || !isText(chat) || !isTextOrNull(topic) || !isTextOrNull(replyTo)) return null;
        return { ...shared, key: roomKeyOf({ installationId: shared.installationId, place, thread, isDirect }), place, thread, isDirect, placeLabel, to: { chat, topic, replyTo }, connectedAtMs: typeof connectedAtMs === 'number' ? connectedAtMs : null };
      },
    });
  }
}

export interface MessengerDoorDeps {
  readonly provider: ManagedBotMessengerProvider;
  readonly name: ChatName;
  readonly api: MessengerApi;
  readonly store: Pick<MessengerThreadStore, 'get' | 'find' | 'update'>;
  readonly files: Pick<ChatFiles, 'load' | 'read' | 'forget'>;
  readonly gate: Pick<ApprovalGate, 'admit' | 'register'>;
  readonly status: Pick<ChatStatusLines, 'show' | 'clear'>;
  /** Null: this server takes no messages for named bots. */
  routes(): Pick<ManagedBotRoutePort, 'resolve' | 'accept' | 'deliver' | 'stop'> | null;
  /** Whether Overdeck listens to this person there now. Rejects when nobody can say. */
  mayWrite(message: MessengerMessage): Promise<boolean>;
  noteEvent?(event: ManagedBotIncomingEvent): Promise<void>;
  /** Default: the one of this process. */
  readonly reactions?: Pick<ChatReactions, 'register' | 'seen' | 'startsWhen'>;
  now(): number;
  log(line: string): void;
}

export interface MessengerDoor {
  /** Resolves when the message is stored or is over. */
  receive(message: MessengerMessage): Promise<void>;
  /** Posts a fixed text. `idle` waits for it, also when the caller does not. */
  tell(message: Pick<MessengerMessage, 'installationId' | 'eventId' | 'connectedAtMs' | keyof MessengerRoom>, text: string): Promise<void>;
  readonly rooms: ChatRoomPort;
  /** Puts the door at the approval gate. Returns what takes it out again. */
  register(): () => void;
  idle(): Promise<void>;
}

/** Nothing goes out until the operator did something, or the service is back. */
const NOT_REACHED: readonly (MessengerErrorCode | null)[] = ['offline', 'unauthorized', 'missing-permission', 'account-changed', 'unsupported-host'];
const NO_BOT = 'Nothing started: no bot takes messages here. Begin with the name of one, or ask the person who runs this Overdeck.';
const EMPTY_TARGET: MessageTarget = { issueId: null, conversation: null, projectKey: null, projects: [] };
const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** Somebody on the list of the connection, as it is now. */
export const isOnMessengerList = (ref: ManagedBotMessengerRef, person: string): boolean => listManagedBotMessengerPeople(ref).some(({ id }) => id === person);

const factsOf = (provider: ManagedBotMessengerProvider): AccountFacts<MessengerMessage> => ({
  account: ({ installationId }) => installationId,
  fileKey: ({ installationId, eventId }) => chatFileKey(provider, installationId, eventId),
});

/** Deletes what came through this connection and waits for the operator. It works without a door at the gate. */
export const forgetMessengerAccount = (gate: Pick<ApprovalGate, 'forgetAccount'>, { provider, installationId }: ManagedBotMessengerRef): void =>
  gate.forgetAccount(provider, installationId, factsOf(provider));

export function messengerDoor(deps: MessengerDoorDeps): MessengerDoor {
  const { provider, name, api, store, now, reactions = chatReactions } = deps;
  const refOf = (installationId: string): ManagedBotMessengerRef => ({ provider, installationId });
  const facts = factsOf(provider);
  const threads = new DeliveryQueue();
  const pending = new Set<Promise<void>>();
  /** Until when the service wants no more posts, by connection. */
  const quietUntil = new Map<string, number>();
  const log = (eventId: string, outcome: string): void => deps.log(`[${provider}-bot] ${eventId} ${outcome}`);

  function follow(work: Promise<void>): void {
    const settled = work.catch(() => undefined).then(() => { pending.delete(settled); });
    pending.add(settled);
  }

  // ---- going out ----

  function connectionOf({ installationId, connectedAtMs }: Pick<PostRoom, 'installationId' | 'connectedAtMs'>): Connection {
    const ref = refOf(installationId);
    return { ref, connectedAtMs: connectedAtMs ?? getManagedBotMessenger(ref)?.createdAtMs ?? null };
  }

  function mustBeOpen({ ref, connectedAtMs }: Connection): void {
    if ((quietUntil.get(ref.installationId) ?? 0) > now()) throw new MessengerError('rate_limited', `${name.label} asked to slow down`);
    const messenger = getManagedBotMessenger(ref);
    if (messenger?.state !== 'active' || messenger.createdAtMs !== connectedAtMs) throw new MessengerError('unauthorized', `${name.label} is not connected any more`);
  }

  /**
   * One part. Gives the id of its message, or null when an earlier try posted it. `isByHand`: a person looks before they send it
   * again, so one without an answer does not block it.
   */
  async function part(connection: Connection, room: MessengerRoom, post: string, [index, count]: readonly [number, number], send: () => Promise<string>, isByHand: boolean): Promise<string | null> {
    mustBeOpen(connection);
    const { ref } = connection;
    const state = beginManagedBotMessengerPost(ref, post, index, count, now());
    if (state === 'done') return null;
    if (state === 'unsure') throw new MessengerError('unsure', `${name.label} did not say whether the message arrived`);
    let id: string;
    try {
      id = await send();
    } catch (error) {
      const isUnsure = !(error instanceof MessengerError) || error.code === 'unsure';
      if (!isUnsure || isByHand) settleManagedBotMessengerPost(ref, post, index, null);
      if (error instanceof MessengerError && error.code === 'rate_limited') quietUntil.set(ref.installationId, now() + (error.retryAfterMs ?? 30_000));
      if (isUnsure && isByHand) throw new MessengerError('unsure', `${name.label} did not say whether it arrived. Look there before you send it again.`);
      throw error;
    }
    settleManagedBotMessengerPost(ref, post, index, 'posted');
    if (!room.isDirect && room.to.replyTo !== null) setManagedBotMessengerRoot(ref, room.place, id, room.thread, now());
    return id;
  }

  /** Gives the id of its last message, as `part` does. */
  async function post(room: PostRoom, id: string, markdown: string, isByHand = false): Promise<string | null> {
    const connection = connectionOf(room);
    const parts = api.split(markdown);
    let last: string | null = null;
    for (const [index, text] of parts.entries()) last = await part(connection, room, id, [index, parts.length], () => api.send(connection.ref, room.to, text), isByHand);
    return last;
  }

  const postFile = (connection: Connection, room: MessengerRoom, id: string, file: Parameters<MessengerApi['sendFile']>[2], signal: AbortSignal, isByHand = false): Promise<string | null> =>
    part(connection, room, id, [0, 1], () => api.sendFile(connection.ref, room.to, file, signal), isByHand);

  const postText = (message: Parameters<MessengerDoor['tell']>[0], text: string): Promise<string | null> => post(message, `${message.eventId}:tell:${hashOf(text)}`, text);

  /** `idle` waits for it also when the caller does not. */
  const tell: MessengerDoor['tell'] = (message, text) => {
    const told = postText(message, text).then(() => undefined);
    follow(told);
    return told;
  };
  const tellLater = (message: MessengerMessage, text: string, outcome: string): void => {
    log(message.eventId, outcome);
    void tell(message, text).catch(() => log(message.eventId, 'not_told'));
  };

  const codeOf = (error: unknown): MessengerErrorCode | null => (error instanceof MessengerError ? error.code : null);
  const { remove } = api;
  /** The one line that a message waits. It is always short, so it is one part. */
  const statusPost = (message: MessengerMessage): ChatStatusPost => ({
    post: (text) => postText(message, text),
    ...(remove === undefined ? {} : {
      async remove(id) {
        const connection = connectionOf(message);
        mustBeOpen(connection);
        await remove(connection.ref, message.to, id);
      },
    }),
    mayRetry: (error) => codeOf(error) === 'rate_limited' || NOT_REACHED.includes(codeOf(error)),
  });
  const rooms = makeChatRooms<MessengerThreadRecord>({
    door: provider,
    store,
    installs: {
      async get(_door, installationId) {
        const messenger = getManagedBotMessenger(refOf(installationId));
        if (messenger === null) return null;
        const people = listManagedBotMessengerPeople(messenger).map(({ id, label }) => ({ id, name: label }));
        return { status: messenger.state === 'active' ? 'active' : 'reconnect', installer: { id: messenger.owner?.id ?? '', name: messenger.owner?.label ?? '' }, allowlist: people };
      },
    },
    now,
    post: async (record, { what, ...words }) => void (await post(record, what, 'markdown' in words ? words.markdown : words.text)),
    postFile: async (record, { id, ...file }, signal) => void (await postFile(connectionOf(record), record, id, file, signal)),
    isUnsure: (error) => codeOf(error) === 'unsure',
    notReached: (error) => NOT_REACHED.includes(codeOf(error)),
    isTransient: (error) => codeOf(error) === 'rate_limited',
    isTooLarge: (error) => codeOf(error) === 'too-large',
    safeAnswer: api.safe,
    resting: api.isResting,
    enabled: async () => true,
    labelOf: async ({ isDirect, placeLabel }) => (isDirect ? `a direct message in ${name.label}` : `${placeLabel} in ${name.label}`),
  });

  // ---- coming in ----

  const reactionTarget = ({ installationId, eventId, to }: MessengerMessage): ReactionTarget => ({ provider, installationId, eventId, place: to.chat });
  const isQuiet = (installationId: string): boolean => (quietUntil.get(installationId) ?? 0) > now() || api.isResting();

  const resolve = async (message: MessengerMessage, as?: ApprovedMessage): Promise<ManagedBotRouteMatch | ManagedBotRouteRefusal | null> => {
    const routes = deps.routes();
    if (routes === null) throw new Error('this server takes no messages for bots');
    const { installationId, person, place, isDirect, thread, words, isReply } = message;
    return routes.resolve({
      sender: { provider, installationId, id: person.id, label: person.label }, place, isDirect, thread, words, mentioned: [],
      hasFiles: hasLoadableFile(message) && as?.withFiles !== false, isReply, otherwise: null,
    });
  };

  /** Stores the message for its bot, then brings its files along. */
  async function pass(message: MessengerMessage, match: ManagedBotRouteMatch, passed: Passed, as?: ApprovedMessage): Promise<void> {
    const routes = deps.routes()!;
    const { installationId, eventId, person } = message;
    const key = roomKeyOf(message);
    await noteChatForRules({ resolveProject: () => null, noteEvent: deps.noteEvent?.bind(deps) }, provider, { installationId, eventId, text: message.words, requester: person.id }, { kind: 'bot', projectKey: match.projectKey });
    await store.update(key, (current) => {
      const { place, thread, isDirect, placeLabel, to } = message;
      return { ...(current ?? emptyChatRecord({ key, installationId, requester: person.id }, now())), requestedBy: person.id, place, thread, isDirect, placeLabel, to, connectedAtMs: message.connectedAtMs ?? null };
    }, now());
    const writer = as === undefined ? null : approvedWriter(name.label, as.writer);
    const textWith = (files: readonly string[], threadLost: boolean): string => botRequest(name, { text: message.words, requester: person.id, thread: null, quote: message.quote, writer, files, threadLost });
    const { turnId, replayed, needsThread } = await routes.accept(match, { eventId, entryId: passed.entryId ?? null, roomKey: key, title: message.words, text: textWith([], true) });
    reactions.startsWhen(reactionTarget(message), { kind: 'turn', turnId });
    log(eventId, replayed ? 'bot_repeated' : 'bot_claimed');
    follow(threads.run(key, async () => {
      const refs = chatFileRefs(message);
      const setKey = facts.fileKey(message);
      try {
        const loaded = refs.length === 0 ? NO_CHAT_FILES : as?.withFiles === false ? allLeft(refs, 'not_approved') : await deps.files.load(setKey, refs, (ref) => api.loadFile(refOf(installationId), ref));
        const set = firstFiles(loaded, MANAGED_BOT_CHAT_MAX_FILES);
        const files = await Promise.all(set.kept.map(async ({ n, name: file, type }) => ({ name: file, type, bytes: await deps.files.read(setKey, n) })));
        const failed = await routes.deliver(turnId, textWith(set.kept.map((file) => file.name), needsThread), files.flatMap(({ bytes, ...file }) => (bytes === null ? [] : [{ ...file, bytes }])));
        if (failed !== null) return tellLater(message, failed, 'bot_not_asked');
        log(eventId, 'bot_asked');
        const left = leftOutLine(set.left);
        if (left !== null) tellLater(message, left, 'files_left_out');
      } catch {
        // `recover` of the routes sends what was stored.
        log(eventId, 'bot_later');
      } finally {
        if (refs.length > 0) await deps.files.forget(setKey);
      }
    }));
  }

  async function carryOut(message: MessengerMessage, match: ManagedBotRouteMatch | ManagedBotRouteRefusal | null, passed: Passed): Promise<void> {
    if (match === null) return message.isReply ? log(message.eventId, 'dropped') : tellLater(message, NO_BOT, 'no_bot');
    if (match.kind === 'refused') return tellLater(message, match.text, `bot_${match.code.replace('-', '_')}`);
    if (!match.isStop) return pass(message, match, passed);
    const wasRunning = await deps.routes()!.stop(match);
    tellLater(message, wasRunning ? CHAT_TEXT.botStopped(match.botName) : CHAT_TEXT.botIdle(match.botName), 'bot_stop');
  }

  /** What was stored before PAN-8196 does not say, and waits for a week at most. */
  const isOfThisConnection = ({ installationId, connectedAtMs }: MessengerMessage): boolean => {
    const messenger = getManagedBotMessenger(refOf(installationId));
    return messenger?.state === 'active' && (connectedAtMs === undefined || connectedAtMs === messenger.createdAtMs);
  };

  const mustBeOfThisConnection = (message: MessengerMessage): void => {
    if (!isOfThisConnection(message)) throw new MessengerError('unauthorized', `${name.label} was disconnected since`);
  };

  const door: GateDoor<MessengerMessage> = {
    name: provider,
    account: facts.account,
    tell,
    status(message, status, text) {
      const shown = showGateStatus(deps.status, message, status, text, statusPost(message));
      follow(shown);
      return shown;
    },
    allowed: async (message) => isOfThisConnection(message) && deps.mayWrite(message),
    current: async () => 'unknown',
    async run(kept, as, passed): Promise<RunResult> {
      // Only what the card showed goes along.
      const message: MessengerMessage = { ...kept, words: as.text, ...(kept.quote === undefined ? {} : approvedQuote(as.context)) };
      return asOutsideRequest(`a request from ${provider}`, async () => {
        const match = await resolve(message, as);
        if (match === null) return { ok: false, reason: 'No bot takes messages from there now.' };
        if (match.kind === 'refused') return { ok: false, reason: match.text };
        const changed = changedSinceCard(as.target, match);
        if (changed !== null) return { ok: false, reason: changed };
        await (match.isStop ? carryOut(message, match, passed) : pass(message, match, passed, as));
        return { ok: true };
      });
    },
    async postAnswer(message, text) {
      mustBeOfThisConnection(message);
      await post(message, `${message.eventId}:answer:${hashOf(text)}`, api.safe(text), true);
    },
    async postFiles(message, files, { arrived, signal }) {
      mustBeOfThisConnection(message);
      const connection = connectionOf(message);
      for (const { name: file, bytes } of files) {
        const id = `${message.eventId}:file:${hashOf(`${file}\n${createHash('sha256').update(bytes).digest('hex')}`)}`;
        await postFile(connection, message, id, { name: file, bytes, words: '' }, signal, true);
        arrived(file);
      }
    },
    files: {
      key: facts.fileKey,
      refs: chatFileRefs,
      load: ({ installationId }, ref) => api.loadFile(refOf(installationId), ref),
    },
  };

  return {
    async receive(arrived) {
      const messenger = getManagedBotMessenger(refOf(arrived.installationId));
      if (messenger?.state !== 'active') return;
      const message: MessengerMessage = { ...arrived, connectedAtMs: messenger.createdAtMs };
      if (!(await deps.mayWrite(message))) return log(message.eventId, 'not_on_the_list');
      await asOutsideRequest(`a request from ${provider}`, async () => {
        const match = await resolve(message);
        // People talk to each other in the thread of a bot, and nobody has to approve that.
        if (match === null && message.isReply) return log(message.eventId, 'dropped');
        const admission = await deps.gate.admit({
          door: provider,
          eventKey: `${provider}:${message.installationId}:${message.eventId}`,
          payload: message,
          holds: () => isOfThisConnection(message),
          writer: { id: message.person.id, name: message.person.label },
          owner: { id: messenger.owner?.id ?? null, name: messenger.owner?.label ?? null },
          async read(): Promise<WrittenMessage> {
            if (match?.kind !== 'bot' || match.isStop) return NO_MODEL;
            return {
              target: { ...EMPTY_TARGET, ...targetOfManagedBot(match) },
              place: message.isDirect ? { key: `person:${message.person.id}`, label: 'Direct message' } : { key: message.place, label: message.placeLabel },
              threadKey: roomKeyOf(message), text: message.words,
              context: async () => ({ ...waitingQuote(message.quote), files: message.files ?? 0 }),
            };
          },
        });
        if (isPassed(admission) || 'waits' in admission) reactions.seen(reactionTarget(message));
        if (!isPassed(admission)) return log(message.eventId, 'waits' in admission ? 'waits' : admission.refused);
        await carryOut(message, match, admission);
      });
    },
    tell,
    rooms,
    register() {
      const fromGate = deps.gate.register(door);
      const react = api.react?.bind(api);
      const fromReactions = react && reactions.register(provider, {
        async react(target, step) {
          if (!isQuiet(target.installationId)) await react(refOf(target.installationId), target, step);
        },
      });
      return () => {
        fromReactions?.();
        fromGate();
      };
    },
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}
