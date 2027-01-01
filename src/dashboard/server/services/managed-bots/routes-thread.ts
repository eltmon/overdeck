/**
 * PAN-8194 WI-1: takes a message from a thread of a connected chat or tracker to one named bot. See docs/managed-bots/routes.md.
 *
 * `resolve` says for whom a message is, in this order:
 *
 * 1. The bot it names first, by its handle or by the mention of an app of its own. Two names, or one that two bots have, are
 *    refused: nobody guesses.
 * 2. In a chat without a name, the one bot that is talked to in this thread already. In a thread with two, a plain reply is for
 *    nobody. Without that, the default bot of the place, unless the message names an issue or a project, or the place is tied.
 * 3. On GitHub and Linear nothing else: an issue belongs to its agent, and a question to a bot there changes nothing for the next
 *    request. Only a session of Linear that is with a bot stays with it (`routeId`).
 *
 * In each case the route must have the place now, so a place that the operator took away ends what was talked about there.
 *
 * Only active routes of the connection that the message came through are looked at, so a bot behind another workspace is not found.
 * Then the sender is asked about, as the provider's event named them, and with the grant they have now. A person without one starts
 * nothing. What they wrote in the thread before stays there, and a bot that somebody else asks reads it as a quotation with its author.
 *
 * `accept` stores the message; `deliver` puts it into a side chat that the sender has with the bot for this thread. From there on it
 * is a message like every other one (`chats-binding.ts`): the grant is asked again before the agent gets it, and what the bot wants to
 * change waits for the operator. The chat belongs to one person, so nobody's message runs with the rights of somebody else.
 */
import { createHash, randomBytes } from 'node:crypto';

import { isManagedBotChatRoute, MANAGED_BOT_CHAT_TITLE_MAX, type ManagedBotProfile, readManagedBotAddress } from '@overdeck/contracts';

import { getManagedBotChatMessage, ROUTED_CHAT_THREAD } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { getManagedBot } from '../../../../lib/overdeck/managed-bot-records.js';
import { addManagedBotRouteDeliveries } from '../../../../lib/overdeck/managed-bot-route-deliveries.js';
import {
  acceptManagedBotRouteTurn,
  bindManagedBotRouteThread,
  countManagedBotRouteThreads,
  getManagedBotRoute,
  getManagedBotRouteThread,
  getManagedBotRouteTurn,
  isInManagedBotRoute,
  isPlaceOfManagedBotRoute,
  isServerOfManagedBotRoute,
  listManagedBotRoutes,
  listManagedBotRouteTurnsInThread,
  listOpenManagedBotRouteTurns,
  managedBotRouteChatOf,
  managedBotRoutesInThread,
  type ManagedBotRouteRecord,
  type ManagedBotRouteThreadRecord,
  type ManagedBotRouteTurnRecord,
  readyManagedBotRouteTurn,
  settleManagedBotRouteTurn,
} from '../../../../lib/overdeck/managed-bot-route-records.js';
import { managedBotRoutePersonId, type ManagedBotAdmission } from './authority-admission.js';
import { bindingManagedBotChats, type ManagedBotChatsDeps, mayUseManagedBotProject } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import type { ManagedBotRouteMatch, ManagedBotRouteMessage, ManagedBotRoutePort, ManagedBotRouteRefusal, ManagedBotRouteSender } from './routes-port.js';

export interface ThreadManagedBotRoutes extends ManagedBotRoutePort {
  /** Sends what was stored and did not reach its bot, because the server stopped in between. */
  recover(): Promise<void>;
}

/** How long `deliver` has before `recover` takes the message as it was stored. Files and a slow provider fit in. */
export const MANAGED_BOT_ROUTE_RECOVER_MS = 5 * 60_000;

/** The whole message, or all of it after the name of the bot. */
const STOP = /^stop[.!]?$/i;
/** The bot has not finished with a message in one of these states. */
const OPEN: readonly unknown[] = ['waiting', 'sending', 'running', 'unknown'];

const newId = (prefix: string): string => `${prefix}${randomBytes(16).toString('hex')}`;
const refused = (code: ManagedBotRouteRefusal['code'], text: string): ManagedBotRouteRefusal => ({ kind: 'refused', code, text });

const AMBIGUOUS = refused('ambiguous', 'Nothing started: more than one bot can be meant. Begin the message with the name of one of them.');
const UNKNOWN_BOT = refused('unknown-bot', 'Nothing started: no bot with this name can be reached here.');
/** The same words for a bot that is not behind this place, so that nobody finds out which bots there are. */
const NOT_HERE = refused('not-here', UNKNOWN_BOT.text);
const NO_ACCESS = refused('no-access', 'Nothing started: you cannot ask this bot from here. The person who runs this Overdeck can allow it.');
const BOT_UNAVAILABLE = refused('bot-unavailable', 'Nothing started: this bot takes no work now.');
const EMPTY = refused('empty', 'Nothing started. Write what the bot should do after its name.');

const NOT_PASSED = {
  'no-access': 'The bot did not get your message: you cannot ask it from here any more.',
  stopped: 'Stopped.',
  'bot-unavailable': 'The bot did not get your message: it takes no work now.',
  'too-many-waiting': 'The bot did not get your message: too many wait already. Ask again when it has answered.',
  failed: 'The bot did not get your message. Ask again.',
} as const;

/** What a chat answered, as a word for the thread. */
function failureOf({ status, body }: ManagedBotAnswer): keyof typeof NOT_PASSED {
  const { code } = body as { code?: unknown };
  if (code === 'bot-unavailable' || code === 'too-many-waiting') return code;
  return status === 403 || status === 404 ? 'no-access' : 'failed';
}

/** What the thread hears of a message that was over before the bot had it. */
const endedText = ({ code }: Pick<ManagedBotRouteTurnRecord, 'code'>): string | null => (code === 'route-off' ? NOT_PASSED['no-access'] : code === 'stopped' ? NOT_PASSED.stopped : null);

/** The person of a thread, as the provider's events name them. */
export const senderOfThread = ({ provider, installationId, person }: Pick<ManagedBotRouteThreadRecord, 'provider' | 'installationId' | 'person'>): ManagedBotRouteSender =>
  ({ provider, installationId, id: person.id.slice(managedBotRoutePersonId({ provider, installationId, id: '' }).length), label: person.label });

export function threadManagedBotRoutes(admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>, deps: ManagedBotChatsDeps, stopMessage: (messageId: string) => Promise<unknown>): ThreadManagedBotRoutes {
  /** Messages this process is handing over right now. */
  const inFlight = new Set<string>();

  /** The bot of a route, and whether this person may ask it now. */
  async function askable(route: ManagedBotRouteRecord, sender: ManagedBotRouteSender): Promise<ManagedBotProfile | ManagedBotRouteRefusal> {
    const caller = await admission.identify({ via: 'route', sender });
    const bot = getManagedBot(route.botId);
    if (!caller || !bot || !admission.rightsAt(caller, bot.id).includes('request') || !mayUseManagedBotProject(caller, bot, route.projectKey, deps.now())) return NO_ACCESS;
    return bot.status === 'active' ? bot : BOT_UNAVAILABLE;
  }

  /** The routes that the message names, or why it names none that counts. Null: it names nobody. */
  function named(routes: readonly ManagedBotRouteRecord[], message: ManagedBotRouteMessage): ManagedBotRouteRecord | ManagedBotRouteRefusal | null {
    const found = new Set(routes.filter(({ identity }) => identity !== null && message.mentioned.includes(identity)));
    const address = readManagedBotAddress(message.words);
    for (const { handle, isCertain } of address.named) {
      const matches = routes.filter(({ botId }) => getManagedBot(botId)?.handle === handle);
      if (matches.length === 0 && isCertain) return UNKNOWN_BOT;
      for (const route of matches) found.add(route);
    }
    if (found.size === 0) return null;
    if (found.size > 1) return AMBIGUOUS;
    const [route] = found as unknown as [ManagedBotRouteRecord];
    if (!isInManagedBotRoute(route, message.place, message.isDirect)) return NOT_HERE;
    return address.rest.trim() === '' && !message.hasFiles ? EMPTY : route;
  }

  /** The bot of this place, or else the one of its whole server. */
  const defaultOf = (routes: readonly ManagedBotRouteRecord[], place: string, isDirect: boolean): ManagedBotRouteRecord | null =>
    routes.find((candidate) => isPlaceOfManagedBotRoute(candidate, place, isDirect)) ?? routes.find((candidate) => isServerOfManagedBotRoute(candidate, place, isDirect)) ?? null;

  async function resolve(message: ManagedBotRouteMessage): Promise<ManagedBotRouteMatch | ManagedBotRouteRefusal | null> {
    const { sender, place, isDirect, thread, isReply, otherwise } = message;
    const routes = listManagedBotRoutes(sender);
    if (routes.length === 0) return null;
    const byName = named(routes, message);
    if (byName !== null && 'kind' in byName) return byName;
    let route = byName;
    if (route === null) {
      if (otherwise === 'work') return null;
      if (isManagedBotChatRoute(sender.provider)) {
        const talking = managedBotRoutesInThread({ ...sender, place, thread });
        if (talking.length > 1) return isReply ? null : AMBIGUOUS;
        route = routes.find(({ id }) => id === talking[0]) ?? (isReply || otherwise !== null ? null : defaultOf(routes, place, isDirect));
      } else {
        route = routes.find(({ id }) => id === message.routeId) ?? null;
      }
    }
    if (route === null || !isInManagedBotRoute(route, place, isDirect)) return null;
    const bot = await askable(route, sender);
    // Somebody else who talks in the thread of a bot is not told anything.
    if ('kind' in bot) return byName === null && isReply && bot.code === 'no-access' ? null : bot;
    return {
      kind: 'bot', routeId: route.id, botId: bot.id, botName: bot.name, projectKey: route.projectKey, message,
      chatId: managedBotRouteChatOf(route.id, { place, thread }, isDirect ? 'direct' : 'place', managedBotRoutePersonId(sender)), isStop: STOP.test(readManagedBotAddress(message.words).rest.trim()),
    };
  }

  /** The chat of this person for this thread. Each try gives the same one. */
  async function chatOf(chats: ReturnType<typeof bindingManagedBotChats>, thread: ManagedBotRouteThreadRecord, title: string | null): Promise<string | ManagedBotAnswer> {
    if (thread.chatId !== null) return thread.chatId;
    const opened = await chats.open(null, thread.botId, { kind: 'side', title: title || null, project: getManagedBotRoute(thread.routeId)?.projectKey ?? null, thread: `${ROUTED_CHAT_THREAD}${thread.id}` });
    if (opened.status >= 300) return opened;
    const { id } = (opened.body as { chat: { id: string } }).chat;
    bindManagedBotRouteThread(thread.id, id);
    return id;
  }

  async function hand(turn: ManagedBotRouteTurnRecord, complete: { text: string; files: Parameters<ManagedBotRoutePort['deliver']>[2] } | null): Promise<string | null> {
    const end = (code: keyof typeof NOT_PASSED): string => {
      settleManagedBotRouteTurn(turn.id, { code });
      return NOT_PASSED[code];
    };
    const thread = getManagedBotRouteThread(turn.threadId);
    if (!thread || thread.endedAtMs !== null) return end('no-access');
    const sender = senderOfThread(thread);
    const chats = bindingManagedBotChats({ identify: () => admission.identify({ via: 'route', sender }), rightsAt: admission.rightsAt }, deps);
    const chatId = await chatOf(chats, thread, turn.title);
    if (typeof chatId !== 'string') return end(failureOf(chatId));
    let ready = turn;
    if (turn.state === 'accepted') {
      const files: string[] = [];
      for (const { name, type, bytes } of complete?.files ?? []) {
        const kept = await chats.addFile(null, chatId, { name, type, contentBase64: bytes.toString('base64') });
        if (kept.status === 201) files.push((kept.body as { file: { id: string } }).file.id);
      }
      ready = readyManagedBotRouteTurn(turn.id, complete?.text ?? turn.text!, files);
      if (ready.state !== 'ready') return endedText(ready);
    }
    const sent = await chats.send(null, chatId, { text: ready.text!, files: ready.files, operationId: turn.id });
    if (sent.status >= 300) return end(failureOf(sent));
    const messageId = (sent.body as { message: { id: string } }).message.id;
    if (settleManagedBotRouteTurn(turn.id, { messageId })) return null;
    // It was stopped, or its route ended, while the chat took it. So it is taken back there.
    await stopMessage(messageId);
    return endedText(getManagedBotRouteTurn(turn.id)!);
  }

  async function handOnce(id: string, complete: Parameters<typeof hand>[1]): Promise<string | null> {
    const turn = getManagedBotRouteTurn(id);
    if (!turn || inFlight.has(id)) return null;
    if (turn.state !== 'accepted' && turn.state !== 'ready') return endedText(turn);
    inFlight.add(id);
    try {
      return await hand(turn, complete);
    } finally {
      inFlight.delete(id);
    }
  }

  const isOpen = ({ state, messageId }: ManagedBotRouteTurnRecord): boolean => state === 'accepted' || state === 'ready' || (messageId !== null && OPEN.includes(getManagedBotChatMessage(messageId)?.status));

  return {
    resolve,

    hasJob: ({ routeId, message }) => listManagedBotRouteTurnsInThread(routeId, message).some(isOpen),

    async stop({ routeId, message }) {
      const open = listManagedBotRouteTurnsInThread(routeId, message, managedBotRoutePersonId(message.sender)).filter(isOpen);
      for (const { id, messageId } of open) {
        if (messageId === null) settleManagedBotRouteTurn(id, { code: 'stopped' });
        else await stopMessage(messageId);
      }
      return open.length > 0;
    },

    async accept({ routeId, projectKey, message }, request) {
      const { sender, place, thread, isDirect } = message;
      const stored = acceptManagedBotRouteTurn({
        turnId: newId('mbrn_'), threadId: newId('mbrb_'), routeId, projectKey, place, thread, audience: isDirect ? 'direct' : 'place',
        person: { kind: 'chat', id: managedBotRoutePersonId(sender), label: sender.label },
        eventId: createHash('sha256').update(request.eventId).digest('hex'), entryId: request.entryId, roomKey: request.roomKey,
        subject: request.subject ?? null, head: request.head ?? null, title: request.title.trim().slice(0, MANAGED_BOT_CHAT_TITLE_MAX), text: request.text,
      }, deps.now());
      if (stored === null) throw new Error('the connection of the bot was changed or ended just now');
      const isFirst = stored.thread.chatId === null;
      return { turnId: stored.turn.id, replayed: stored.replayed, needsThread: isFirst || countManagedBotRouteThreads({ ...sender, place, thread }) > 1 };
    },

    deliver: (turnId, text, files) => handOnce(turnId, { text, files }),

    async recover() {
      for (const turn of listOpenManagedBotRouteTurns()) {
        if (deps.now() - turn.createdAtMs < MANAGED_BOT_ROUTE_RECOVER_MS) continue;
        try {
          const failed = await handOnce(turn.id, null);
          // Nobody waits for this any more, so it takes the way of an answer.
          if (failed !== null) addManagedBotRouteDeliveries(turn, null, [{ artifact: 'answer', kind: 'text', content: failed }], deps.now());
        } catch (error) {
          console.error(`[managed-bot-routes] turn ${turn.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
  };
}
