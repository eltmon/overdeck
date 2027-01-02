/**
 * PAN-8196 WI-1: the named bots in Feishu and in Lark. See docs/managed-bots/localchat.md.
 *
 * Each of the two has an adapter of its own, with its own host, threads, people and apps. Overdeck opens the long connection of an app
 * from the computer on which the operator connected it, and on no other one. Before each connection the service names the app, its bot
 * and its company, and when that is not what the operator confirmed, nothing is received.
 *
 * An event is answered when its message is stored, so a break brings again what was not. The id of the message counts, as the service
 * asks for: the same message can come with another event.
 *
 * What is one thread, and so one chat with a bot: a direct chat as a whole, and everywhere else a message with everything that is
 * said under it (`m<first message>`), whether as a reply, in a thread or in a topic. An answer of the bot that stands alone, because
 * the message it answers was taken back, belongs to the thread of that message.
 */
import { WebSocket } from 'ws';

import { chatQuote, type ManagedBotMessengerBinding } from '@overdeck/contracts';

import {
  finishManagedBotMessengerEvent,
  isManagedBotMessengerEventSeen,
  listManagedBotMessengerPlaces,
  type ManagedBotMessengerRecord,
  type ManagedBotMessengerRef,
  managedBotMessengerRootOf,
  noteManagedBotMessengerPlace,
  setManagedBotMessengerRoot,
  useManagedBotMessengerCode,
} from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { messengerToken } from '../../../../lib/overdeck/managed-bot-messenger-secrets.js';
import { type ApprovalGate, approvalGate } from '../approval-gate.js';
import { ChatFileTryLater, type ChatFiles, chatFiles } from '../chat-files.js';
import { registerChatRooms } from '../chat-rooms.js';
import { tellManagedBotRules } from '../chat-rule-events.js';
import { chatStatusLines } from '../chat-status-line.js';
import type { ManagedBotIncomingEvent } from './automation-event-port.js';
import { createLarkApi, type LarkApi, type LarkMessage, LARK_REGIONS, type LarkRegion, readLarkEvent } from './localchat-lark-api.js';
import { larkConnection, type LarkSocket } from './localchat-lark-socket.js';
import { safeLarkText, splitLarkText } from './localchat-lark-text.js';
import { type ManagedBotMessengers, MESSENGER_TEXT, messengerReceivers, type MessengerReceiving } from './messengers-adapter.js';
import { isOnMessengerList, MESSENGER_STALE_MS, messengerDoor, type MessengerDoorDeps, MessengerError, type MessengerMessage, MessengerThreadStore } from './messengers-door.js';
import { currentManagedBotRoutes } from './routes-port.js';

/** Names from the list of the service, which has no eyes. */
const LARK_REACTIONS = { seen: 'GLANCE', started: 'THUMBSUP' } as const;
/** The service brings an event five times at most. */
const TRIES_MAX = 5;
const NAMES_MAX = 1_000;
/** Of 100 groups each. The list of places keeps 500. */
const GROUP_PAGES_MAX = 5;

export interface LarkLocalchatDeps {
  readonly api: LarkApi;
  readonly gate: Pick<ApprovalGate, 'admit' | 'register'>;
  readonly status: MessengerDoorDeps['status'];
  readonly store: MessengerDoorDeps['store'];
  readonly files: Pick<ChatFiles, 'load' | 'read' | 'forget'>;
  readonly routes: MessengerDoorDeps['routes'];
  readonly reactions?: MessengerDoorDeps['reactions'];
  connect(url: string): LarkSocket;
  /** This computer. */
  selfId(): Promise<string>;
  noteEvent(event: ManagedBotIncomingEvent): Promise<void>;
  now(): number;
  log(line: string): void;
}

const defaultDeps = (region: LarkRegion): LarkLocalchatDeps => ({
  api: createLarkApi(region), gate: approvalGate, status: chatStatusLines, store: new MessengerThreadStore(region), files: chatFiles, routes: currentManagedBotRoutes,
  connect: (url) => new WebSocket(url, { maxPayload: 32 * 1024 * 1024, handshakeTimeout: 15_000 }), selfId: async () => (await ensureEnvironmentIdentity()).environmentId,
  noteEvent: tellManagedBotRules, now: Date.now, log: (line) => console.info(line),
});

export function larkManagedBotLocalchat(region: LarkRegion, given: Partial<LarkLocalchatDeps> = {}): ManagedBotMessengers {
  const deps = { ...defaultDeps(region), ...given };
  const { api, now } = deps;
  const { label } = LARK_REGIONS[region];
  const log = (id: string, outcome: string): void => deps.log(`[${region}-bot] ${id} ${outcome}`);
  /** Names of people, which the events leave out. */
  const names = new Map<string, string>();
  const failures = new Map<string, number>();

  async function withToken<T>(ref: ManagedBotMessengerRef, run: (token: string) => Promise<T>): Promise<T> {
    const token = await messengerToken(ref);
    if (token === null) throw new MessengerError('unauthorized', `${label} is not connected any more`);
    return run(token);
  }

  const door = messengerDoor({
    provider: region, name: { source: region, label, place: 'group' }, store: deps.store, files: deps.files, gate: deps.gate, status: deps.status, routes: deps.routes, reactions: deps.reactions, noteEvent: deps.noteEvent, now, log: deps.log,
    mayWrite: async ({ installationId, person }) => isOnMessengerList({ provider: region, installationId }, person.id),
    api: {
      split: splitLarkText, safe: safeLarkText, isResting: api.isResting,
      send: (ref, to, part) => withToken(ref, (token) => api.send(token, to, part)),
      sendFile: (ref, to, file, signal) => withToken(ref, (token) => api.sendFile(token, to, file, signal)),
      // `msg:<message>`.
      react: (ref, { eventId }, step) => withToken(ref, (token) => api.react(token, eventId.slice('msg:'.length), LARK_REACTIONS[step])),
      remove: (ref, _to, id) => withToken(ref, (token) => api.deleteMessage(token, id)),
      async loadFile(ref, { ref: id }) {
        try {
          return await withToken(ref, (token) => api.file(token, id!));
        } catch (error) {
          if (error instanceof MessengerError && (error.code === 'rate_limited' || error.code === 'offline')) throw new ChatFileTryLater(error.retryAfterMs === null ? null : Math.ceil(error.retryAfterMs / 1_000));
          return { why: 'not_loaded' };
        }
      },
    },
  });

  /** A name is nice to have. Without the permission for it, or an answer, the id stands there. */
  async function nameOf(ref: ManagedBotMessengerRef, person: string): Promise<string> {
    const key = `${ref.installationId}:${person}`;
    const known = names.get(key);
    if (known !== undefined) return known;
    const name = await withToken(ref, (token) => api.personName(token, person)).catch(() => null);
    if (name === null) return person;
    if (names.size >= NAMES_MAX) names.delete(names.keys().next().value!);
    names.set(key, name);
    return name;
  }

  async function placeLabelOf(ref: ManagedBotMessengerRef, { place, isDirect }: Pick<MessengerMessage, 'place' | 'isDirect'>): Promise<string> {
    if (isDirect) return 'Direct message';
    const known = listManagedBotMessengerPlaces(ref).find(({ id }) => id === place)?.label;
    const name = known ?? await withToken(ref, (token) => api.groupName(token, place)).catch(() => null) ?? place;
    noteManagedBotMessengerPlace(ref, place, name, now());
    return name;
  }

  /** The thread, and the words that the message replies to when the bot cannot have them in its chat. */
  async function located(messenger: ManagedBotMessengerRecord, { message, messageId, root, topic, repliesTo }: LarkMessage): Promise<MessengerMessage> {
    const { place, isDirect } = message;
    const rootOf = (id: string | null): string | null => (id === null ? null : managedBotMessengerRootOf(messenger, place, id));
    const known = rootOf(topic);
    const thread = isDirect && topic === null ? '' : known ?? rootOf(root) ?? rootOf(repliesTo) ?? `m${root ?? messageId}`;
    if (topic !== null) setManagedBotMessengerRoot(messenger, place, topic, thread, now());
    const person = { id: message.person.id, label: await nameOf(messenger, message.person.id) };
    const read = { ...message, person, thread, placeLabel: await placeLabelOf(messenger, message) };
    // In a thread every message hangs on the first one, which is no quotation.
    if (repliesTo === null || rootOf(repliesTo) !== null || (known !== null && repliesTo === root)) return read;
    try {
      const { text, writer } = await withToken(messenger, (token) => api.quoted(token, repliesTo));
      return writer === null ? read : { ...read, quote: chatQuote(text, await nameOf(messenger, writer)) };
    } catch {
      return { ...read, quote: chatQuote(null, null) };
    }
  }

  const tell = (message: MessengerMessage, text: string): Promise<void> => door.tell(message, text).catch(() => log(message.eventId, 'not_told'));

  /** Rejects when the message has to come again. */
  async function take(messenger: ManagedBotMessengerRecord, inbound: LarkMessage): Promise<void> {
    const { message: { eventId, person, place, isDirect }, code } = inbound;
    if (code !== null) {
      const linked = useManagedBotMessengerCode(messenger, code, { id: person.id, label: await nameOf(messenger, person.id) }, now());
      log(eventId, `code_${linked ?? 'refused'}`);
      if (linked !== null) return tell({ ...inbound.message, placeLabel: 'Direct message', thread: '' }, linked === 'full' ? MESSENGER_TEXT.listFull : linked === 'owner' ? MESSENGER_TEXT.linkedOwner : MESSENGER_TEXT.linkedPerson);
    }
    // Who is a stranger costs the service no request and gets no answer, whatever they reply to.
    if (!isOnMessengerList(messenger, person.id)) return log(eventId, 'not_on_the_list');
    // An app that may read a whole group gets what people say to each other.
    if (!isDirect && !inbound.isMentioned && (inbound.repliesTo === null || managedBotMessengerRootOf(messenger, place, inbound.repliesTo) === null)) return;
    const message = await located(messenger, inbound);
    if (inbound.isForwarded) return tell(message, MESSENGER_TEXT.forwarded);
    if (message.words === '' && !message.files && !message.quote?.text) return tell(message, MESSENGER_TEXT.help);
    return door.receive(message);
  }

  async function confirmed(messenger: ManagedBotMessengerRecord, token: string): Promise<ManagedBotMessengerBinding> {
    const { installationId, binding } = await api.identity(token);
    const { binding: before } = messenger;
    if (before === null || installationId !== messenger.installationId || binding.self !== before.self || binding.account.id !== before.account.id) {
      throw new MessengerError('account-changed', `${label} names another bot or company than before`);
    }
    return before;
  }

  async function receive({ messenger, token, receiver, signal, renew, arrived }: MessengerReceiving): Promise<void> {
    const binding = await confirmed(messenger, token);
    const { url, pingMs } = await api.endpoint(token);
    const done = (event: string, isStale: boolean): void => {
      if (!finishManagedBotMessengerEvent(messenger, receiver, { event, cursor: '{}', isStale }, now())) throw new MessengerError('offline', 'another process receives now');
    };

    async function onEvent(payload: unknown): Promise<void> {
      const inbound = readLarkEvent(payload, region, messenger.installationId, binding);
      if (inbound === null) return;
      if (inbound.kind === 'foreign') return log(messenger.installationId, 'foreign_event');
      if (!renew()) throw new MessengerError('offline', 'another process receives now');
      const eventId = inbound.kind === 'place' ? inbound.eventId : inbound.message.eventId;
      if (isManagedBotMessengerEventSeen(messenger, eventId)) return;
      if (inbound.kind === 'place') {
        noteManagedBotMessengerPlace(messenger, inbound.place, inbound.label, now());
        return done(eventId, false);
      }
      let isStale = now() - inbound.message.sentAtMs > MESSENGER_STALE_MS;
      const key = `${messenger.installationId}:${eventId}`;
      if (!isStale) {
        try {
          await take(messenger, inbound);
        } catch (error) {
          const tries = (failures.get(key) ?? 0) + 1;
          failures.set(key, tries);
          if (tries < TRIES_MAX) throw error;
          isStale = true;
        }
      }
      failures.delete(key);
      if (isStale) log(eventId, 'skipped');
      done(eventId, isStale);
    }

    /** For the setup, which offers them as places. Each page is kept before the next one is asked for. */
    async function noteGroups(): Promise<void> {
      let after: string | null = null;
      for (let page = 0; page < GROUP_PAGES_MAX; page++) {
        const { groups, next }: Awaited<ReturnType<LarkApi['groups']>> = await api.groups(token, after);
        for (const { id, label: name } of groups) noteManagedBotMessengerPlace(messenger, id, name, now());
        if (next === null || next === after) return;
        after = next;
      }
    }

    await larkConnection({
      label, url, pingMs, connect: deps.connect, signal, onEvent, onBeat: renew,
      onOpen() {
        arrived();
        void noteGroups().catch(() => log(messenger.installationId, 'groups_unread'));
      },
    });
  }

  const receivers = messengerReceivers(region, receive, deps);
  let close: (() => void) | null = null;

  return {
    provider: region,
    door,
    start() {
      if (close !== null) return;
      const closings = [door.register(), registerChatRooms(region, door.rooms)];
      close = () => { for (const end of closings) end(); };
      receivers.start();
    },
    async stop() {
      close?.();
      close = null;
      await receivers.stop();
    },
    wake: receivers.wake,
    end: receivers.end,
    inspect: async (token) => ({ identity: await api.identity(token), webhook: null }),
    removeWebhook: async () => undefined,
    linkOf: ({ link }) => link,
    tellPerson: ({ installationId }, person, id, text) => door.tell({ installationId, eventId: id, place: person, thread: '', isDirect: true, to: { chat: person, topic: null, replyTo: null } }, text),
  };
}
