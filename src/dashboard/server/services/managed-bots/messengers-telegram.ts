/**
 * PAN-8195 WI-1: the named bots in Telegram. See docs/managed-bots/messengers.md.
 *
 * Overdeck asks Telegram for messages from this computer (`getUpdates`), so nothing here has to be reachable from outside. One
 * update is done with when its message is stored; then it counts as seen and the offset moves, in one step, and only the next
 * request tells Telegram to forget it. After a stop in between, Telegram sends it again and it does nothing twice.
 *
 * What is one thread, and so one chat with a bot:
 * - each topic of a forum, and each topic of a direct chat that has them (`t<id>`; `t1` is the General topic),
 * - a direct chat without topics as a whole,
 * - in a group without topics, a message to the bot and everything that replies to it (`m<id>`).
 */
import {
  finishManagedBotMessengerEvent,
  isManagedBotMessengerEventSeen,
  type ManagedBotMessengerRecord,
  type ManagedBotMessengerRef,
  managedBotMessengerRootOf,
  noteManagedBotMessengerPlace,
  setManagedBotMessengerRoot,
  useManagedBotMessengerCode,
} from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { messengerToken } from '../../../../lib/overdeck/managed-bot-messenger-secrets.js';
import { type ApprovalGate, approvalGate } from '../approval-gate.js';
import { ChatFileTryLater, type ChatFiles, chatFiles } from '../chat-files.js';
import { registerChatRooms } from '../chat-rooms.js';
import { tellManagedBotRules } from '../chat-rule-events.js';
import type { ManagedBotIncomingEvent } from './automation-event-port.js';
import { type MessengerAdapter, messengerReceivers, type MessengerReceiving } from './messengers-adapter.js';
import { isOnMessengerList, MESSENGER_STALE_MS, messengerDoor, type MessengerDoor, type MessengerDoorDeps, MessengerError, type MessengerMessage, MessengerThreadStore } from './messengers-door.js';
import { createTelegramApi, readTelegramUpdate, type TelegramApi, type TelegramInbound } from './messengers-telegram-api.js';
import { safeTelegramText, splitTelegramText } from './messengers-telegram-text.js';
import { currentManagedBotRoutes } from './routes-port.js';

/** After a week without a message Telegram may begin to count anew, so an older offset could hide messages. */
const OFFSET_KEPT_MS = 6 * 86_400_000;
/** An update that fails this often for a reason of Overdeck's own is skipped, so that it does not hold up everybody else's. */
const TRIES_MAX = 10;

export const MESSENGER_TEXT = {
  linkedOwner: 'This account is yours in Overdeck now. Write here to ask the bots that you connect to it.',
  linkedPerson: 'You are on the list. The person who runs this Overdeck still has to say which bot you can ask.',
  listFull: 'Nobody else can be added to this bot now.',
  help: 'Write here what you want a bot to do, with its name first. Write "stop" to end what it does.',
  forwarded: 'Nothing started: a forwarded message is not a request. Reply to it, and write what you want to know.',
} as const;

export interface TelegramMessengerDeps {
  readonly api: TelegramApi;
  readonly gate: Pick<ApprovalGate, 'admit' | 'register'>;
  readonly store: MessengerDoorDeps['store'];
  readonly files: Pick<ChatFiles, 'load' | 'read' | 'forget'>;
  readonly routes: MessengerDoorDeps['routes'];
  noteEvent(event: ManagedBotIncomingEvent): Promise<void>;
  now(): number;
  log(line: string): void;
}

export interface TelegramManagedBotMessengers extends MessengerAdapter {
  start(): void;
  /** Resolves when nothing is received any more. */
  stop(): Promise<void>;
  readonly door: MessengerDoor;
}

const defaultDeps = (): TelegramMessengerDeps => ({
  api: createTelegramApi(), gate: approvalGate, store: new MessengerThreadStore('telegram'), files: chatFiles, routes: currentManagedBotRoutes,
  noteEvent: tellManagedBotRules, now: Date.now, log: (line) => console.info(line),
});

export function telegramManagedBotMessengers(given: Partial<TelegramMessengerDeps> = {}): TelegramManagedBotMessengers {
  const deps = { ...defaultDeps(), ...given };
  const { api, now } = deps;

  async function withToken<T>(ref: ManagedBotMessengerRef, run: (token: string) => Promise<T>): Promise<T> {
    const token = await messengerToken(ref);
    if (token === null) throw new MessengerError('unauthorized', 'Telegram is not connected any more');
    return run(token);
  }

  const door = messengerDoor({
    provider: 'telegram', name: { source: 'telegram', label: 'Telegram', place: 'group' }, store: deps.store, files: deps.files, gate: deps.gate, routes: deps.routes, noteEvent: deps.noteEvent, now, log: deps.log,
    mayWrite: async ({ installationId, person }) => isOnMessengerList({ provider: 'telegram', installationId }, person.id),
    api: {
      split: splitTelegramText, safe: safeTelegramText, isResting: api.isResting,
      send: (ref, to, part) => withToken(ref, (token) => api.sendMessage(token, to, part)),
      sendFile: (ref, to, file, signal) => withToken(ref, (token) => api.sendDocument(token, to, file, signal)),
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

  function threadOf(ref: ManagedBotMessengerRef, { message, topic, repliesTo, messageId }: Extract<TelegramInbound, { kind: 'message' }>): string {
    if (topic !== null) return topic === 'general' ? 't1' : `t${topic}`;
    if (message.isDirect) return '';
    const root = repliesTo === null ? `m${messageId}` : managedBotMessengerRootOf(ref, message.place, repliesTo) ?? `m${repliesTo}`;
    setManagedBotMessengerRoot(ref, message.place, messageId, root, now());
    return root;
  }

  const tell = (message: MessengerMessage, text: string): Promise<void> => door.tell(message, text).catch(() => deps.log(`[telegram-bot] ${message.eventId} not_told`));

  /** Rejects when the update has to come again. */
  async function take(messenger: ManagedBotMessengerRecord, inbound: TelegramInbound): Promise<void> {
    if (inbound.kind === 'place') return noteManagedBotMessengerPlace(messenger, inbound.place, inbound.label, now());
    if (inbound.kind === 'code') {
      const message = { ...inbound.message, thread: '' };
      const linked = useManagedBotMessengerCode(messenger, inbound.code, message.person, now());
      deps.log(`[telegram-bot] ${message.eventId} code_${linked ?? 'refused'}`);
      // A wrong code gets no answer, like everybody who is not on the list.
      return linked === null ? undefined : tell(message, linked === 'full' ? MESSENGER_TEXT.listFull : linked === 'owner' ? MESSENGER_TEXT.linkedOwner : MESSENGER_TEXT.linkedPerson);
    }
    const isKnown = isOnMessengerList(messenger, inbound.message.person.id);
    if (!isKnown) return deps.log(`[telegram-bot] ${inbound.message.eventId} not_on_the_list`);
    const message: MessengerMessage = { ...inbound.message, thread: threadOf(messenger, inbound) };
    if (!message.isDirect) noteManagedBotMessengerPlace(messenger, message.place, message.placeLabel, now());
    if (inbound.isForwarded) return tell(message, MESSENGER_TEXT.forwarded);
    if (message.words === '' && !message.files && !message.quote?.text) return tell(message, MESSENGER_TEXT.help);
    return door.receive(message);
  }

  const failures = new Map<string, number>();

  async function receive({ messenger, token, receiver, signal, renew, arrived }: MessengerReceiving): Promise<void> {
    const { cursor, cursorAtMs } = messenger;
    let offset = cursor !== null && cursorAtMs !== null && now() - cursorAtMs < OFFSET_KEPT_MS ? (JSON.parse(cursor) as { offset: number }).offset : null;
    let usedAtMs = cursorAtMs ?? 0;
    while (!signal.aborted && renew()) {
      if (now() - usedAtMs >= OFFSET_KEPT_MS) offset = null;
      const updates = await api.updates(token, offset, signal);
      arrived();
      for (const update of updates) {
        const id = update['update_id'];
        if (!Number.isSafeInteger(id)) continue;
        if (!renew()) return;
        const event = `update:${String(id)}`;
        const inbound = isManagedBotMessengerEventSeen(messenger, event) ? null : readTelegramUpdate(update, messenger);
        let isStale = inbound !== null && inbound.kind !== 'place' && now() - inbound.message.sentAtMs > MESSENGER_STALE_MS;
        if (inbound !== null && !isStale) {
          const key = `${messenger.installationId}:${event}`;
          try {
            await take(messenger, inbound);
          } catch (error) {
            const tries = (failures.get(key) ?? 0) + 1;
            // Telegram keeps it, and sends it again with the next request.
            if (error instanceof MessengerError || tries < TRIES_MAX) {
              if (!(error instanceof MessengerError)) failures.set(key, tries);
              throw error;
            }
            isStale = true;
          }
          failures.delete(key);
        }
        if (isStale) deps.log(`[telegram-bot] ${event} skipped`);
        const next = (id as number) + 1;
        if (!finishManagedBotMessengerEvent(messenger, receiver, { event, cursor: JSON.stringify({ offset: next }), isStale }, now())) return;
        [offset, usedAtMs] = [next, now()];
      }
    }
  }

  const receivers = messengerReceivers('telegram', receive, deps);
  let close: (() => void) | null = null;

  return {
    provider: 'telegram',
    door,
    start() {
      if (close !== null) return;
      const closings = [door.register(), registerChatRooms('telegram', door.rooms)];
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
    async inspect(token) {
      const [identity, webhook] = [await api.me(token), await api.webhook(token)];
      return { identity, webhook };
    },
    removeWebhook: (token) => api.removeWebhook(token),
    linkOf: ({ link }, code) => `${link}?start=${code}`,
    tellPerson: ({ installationId }, person, id, text) => door.tell({ installationId, eventId: id, place: person, thread: '', isDirect: true, to: { chat: person, topic: null, replyTo: null } }, text),
  };
}
