/**
 * PAN-8195 WI-2: the named bots in Discord. See docs/managed-bots/messengers.md.
 *
 * Overdeck connects to the gateway of Discord from this computer. One event is done with when its message is stored; then it counts
 * as seen and the session moves on, in one step. After a break Discord brings again what came after that, and a message that it
 * brings twice does nothing twice. What was written while Overdeck was away for longer than Discord waits is not read later.
 *
 * Who may write: people who linked their account, and those with a role that the operator gave to a bot (`messengers-roles.ts`).
 * Discord is asked about it for every message from a server, and for every message of somebody who could have such a role, also once
 * more when the operator approves one. When Discord does not answer, the message waits and nothing starts.
 *
 * What is one thread, and so one chat with a bot: a thread of Discord (`t<id>`), a direct chat as a whole, and in a channel a
 * message to the bot with everything that replies to it (`m<id>`). A place is `<server>/<channel>`.
 */
import { WebSocket } from 'ws';

import {
  finishManagedBotMessengerEvent,
  isManagedBotMessengerEventSeen,
  listManagedBotMessengerPlaces,
  type ManagedBotMessengerRecord,
  type ManagedBotMessengerRef,
  managedBotMessengerRootOf,
  noteManagedBotMessengerPlace,
  noteManagedBotMessengerRole,
  setManagedBotMessengerRoot,
  setManagedBotMessengerServer,
  useManagedBotMessengerCode,
} from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { messengerToken } from '../../../../lib/overdeck/managed-bot-messenger-secrets.js';
import { type ApprovalGate, approvalGate } from '../approval-gate.js';
import { ChatFileTryLater, type ChatFiles, chatFiles } from '../chat-files.js';
import { REACTION_EMOJI } from '../chat-reactions.js';
import { registerChatRooms } from '../chat-rooms.js';
import { tellManagedBotRules } from '../chat-rule-events.js';
import { chatStatusLines } from '../chat-status-line.js';
import type { ManagedBotIncomingEvent } from './automation-event-port.js';
import { type ManagedBotMessengers, MESSENGER_TEXT, messengerReceivers, type MessengerReceiving } from './messengers-adapter.js';
import { createDiscordApi, type DiscordApi, type DiscordChannel, discordId, type DiscordInbound, discordLine, type DiscordObject, isDiscordObject, readDiscordMessage } from './messengers-discord-api.js';
import { discordGateway, type DiscordSession, type DiscordSocket, namedInServer, readDiscordSession } from './messengers-discord-gateway.js';
import { safeDiscordText, splitDiscordText } from './messengers-discord-text.js';
import { isOnMessengerList, MESSENGER_STALE_MS, messengerDoor, type MessengerDoorDeps, MessengerError, type MessengerMessage, MessengerThreadStore } from './messengers-door.js';
import { discordRoleId, followRoles, peopleWithRoleGrant, roleGrantsOf } from './messengers-roles.js';
import { currentManagedBotRoutes } from './routes-port.js';

const CHANNEL_KEPT_MS = 10 * 60_000;
/** How long somebody without access is not asked about again, so that their messages cost Discord nothing. */
const STRANGER_MS = 30_000;
const ROLES_AGAIN_MS = 15 * 60_000;
const KEPT_MAX = 1_000;
const CHANNELS_MAX = 200;
/** An event that fails this often for a reason of Overdeck's own is skipped, so that it does not hold up everybody else's. */
const TRIES_MAX = 10;
/** Channels for text and for news. */
const CHANNEL_TYPES: readonly unknown[] = [0, 5];

export interface DiscordMessengerDeps {
  readonly api: DiscordApi;
  readonly gate: Pick<ApprovalGate, 'admit' | 'register'>;
  readonly status: MessengerDoorDeps['status'];
  readonly store: MessengerDoorDeps['store'];
  readonly files: Pick<ChatFiles, 'load' | 'read' | 'forget'>;
  readonly routes: MessengerDoorDeps['routes'];
  readonly reactions?: MessengerDoorDeps['reactions'];
  connect(url: string): DiscordSocket;
  noteEvent(event: ManagedBotIncomingEvent): Promise<void>;
  now(): number;
  log(line: string): void;
}

const defaultDeps = (): DiscordMessengerDeps => ({
  api: createDiscordApi(), gate: approvalGate, status: chatStatusLines, store: new MessengerThreadStore('discord'), files: chatFiles, routes: currentManagedBotRoutes,
  connect: (url) => new WebSocket(url, { maxPayload: 32 * 1024 * 1024, handshakeTimeout: 15_000 }), noteEvent: tellManagedBotRules, now: Date.now, log: (line) => console.info(line),
});

/** Keeps the newest entries. */
function remember<T>(map: Map<string, T>, key: string, value: T): T {
  map.delete(key);
  map.set(key, value);
  if (map.size > KEPT_MAX) map.delete(map.keys().next().value!);
  return value;
}

export function discordManagedBotMessengers(given: Partial<DiscordMessengerDeps> = {}): ManagedBotMessengers {
  const deps = { ...defaultDeps(), ...given };
  const { api, now } = deps;
  const channels = new Map<string, { readonly channel: DiscordChannel; readonly untilMs: number }>();
  const strangers = new Map<string, number>();
  /** Messages whose writer was looked at a moment ago, before the door asks. */
  const checked = new Set<string>();
  const failures = new Map<string, number>();

  async function withToken<T>(ref: ManagedBotMessengerRef, run: (token: string) => Promise<T>): Promise<T> {
    const token = await messengerToken(ref);
    if (token === null) throw new MessengerError('unauthorized', 'Discord is not connected any more');
    return run(token);
  }

  /** Asks Discord for the roles in every server that a grant names, and brings the access of this person in line with them. */
  async function lookAt(ref: ManagedBotMessengerRef, person: MessengerMessage['person'], server: string | null): Promise<{ readonly isMember: boolean; readonly hasRole: boolean }> {
    const servers = new Set([...roleGrantsOf(ref, now()).map((grant) => grant.server), ...(server === null ? [] : [server])]);
    const rolesAt = new Map<string, readonly string[]>();
    for (const id of servers) {
      const roles = await withToken(ref, (token) => api.rolesOf(token, id, person.id));
      if (roles !== null) rolesAt.set(id, roles);
    }
    const hasRole = followRoles(ref, person, rolesAt, now());
    return { isMember: server === null || rolesAt.has(server), hasRole };
  }

  async function mayAsk({ installationId, person, server }: Pick<MessengerMessage, 'installationId' | 'person' | 'server'>): Promise<boolean> {
    const ref = { provider: 'discord', installationId } as const;
    const key = `${installationId}:${person.id}`;
    const isListed = isOnMessengerList(ref, person.id);
    if (!isListed && (strangers.get(key) ?? 0) > now()) return false;
    const { isMember, hasRole } = await lookAt(ref, person, server);
    if (isMember && (isListed || hasRole)) return true;
    remember(strangers, key, now() + STRANGER_MS);
    return false;
  }

  const door = messengerDoor({
    provider: 'discord', name: { source: 'discord', label: 'Discord', place: 'channel' }, store: deps.store, files: deps.files, gate: deps.gate, status: deps.status, routes: deps.routes, reactions: deps.reactions, noteEvent: deps.noteEvent, now, log: deps.log,
    mayWrite: async (message) => checked.delete(message.eventId) || mayAsk(message),
    api: {
      split: splitDiscordText, safe: safeDiscordText, isResting: api.isResting,
      send: (ref, to, part) => withToken(ref, (token) => api.send(token, to, part)),
      sendFile: (ref, to, file, signal) => withToken(ref, (token) => api.sendFile(token, to, file, signal)),
      // `msg:<message>`.
      react: (ref, { place, eventId }, step) => withToken(ref, (token) => api.react(token, place!, eventId.slice('msg:'.length), REACTION_EMOJI[step])),
      remove: (ref, to, id) => withToken(ref, (token) => api.deleteMessage(token, to, id)),
      async loadFile(_ref, { ref: url }) {
        try {
          return await api.file(url!);
        } catch (error) {
          if (error instanceof MessengerError && error.code === 'offline') throw new ChatFileTryLater(null);
          return { why: 'not_loaded' };
        }
      },
    },
  });

  async function channelOf(ref: ManagedBotMessengerRef, id: string): Promise<DiscordChannel> {
    const known = channels.get(id);
    if (known && known.untilMs > now()) return known.channel;
    return remember(channels, id, { channel: await withToken(ref, (token) => api.channel(token, id)), untilMs: now() + CHANNEL_KEPT_MS }).channel;
  }

  const nameOfServer = (ref: ManagedBotMessengerRef, server: string): string => listManagedBotMessengerPlaces(ref).find(({ id }) => id === server)?.label ?? 'a server';

  /** Asks Discord what the channel is: a thread belongs to the channel it was opened in. */
  async function located(ref: ManagedBotMessengerRef, { message, channel, repliesTo }: DiscordInbound): Promise<MessengerMessage> {
    const { server } = message;
    if (server === null) return { ...message, place: channel, placeLabel: 'Direct message', thread: '' };
    const { parent, name } = await channelOf(ref, channel);
    const place = `${server}/${parent ?? channel}`;
    const placeLabel = `#${parent === null ? name : (await channelOf(ref, parent)).name} (${nameOfServer(ref, server)})`;
    if (parent !== null) return { ...message, place, placeLabel, thread: `t${channel}` };
    const id = message.to.replyTo!;
    const thread = repliesTo === null ? `m${id}` : managedBotMessengerRootOf(ref, place, repliesTo) ?? `m${repliesTo}`;
    setManagedBotMessengerRoot(ref, place, id, thread, now());
    return { ...message, place, placeLabel, thread };
  }

  const tell = (message: MessengerMessage, text: string): Promise<void> => door.tell(message, text).catch(() => deps.log(`[discord-bot] ${message.eventId} not_told`));

  /** Rejects when the message has to come again. */
  async function take(messenger: ManagedBotMessengerRecord, inbound: DiscordInbound): Promise<void> {
    const { message: { eventId, person }, channel, code } = inbound;
    if (code !== null) {
      const linked = useManagedBotMessengerCode(messenger, code, person, now());
      deps.log(`[discord-bot] ${eventId} code_${linked ?? 'refused'}`);
      if (linked !== null) {
        strangers.delete(`${messenger.installationId}:${person.id}`);
        return tell({ ...inbound.message, place: channel, placeLabel: 'Direct message', thread: '' }, linked === 'full' ? MESSENGER_TEXT.listFull : linked === 'owner' ? MESSENGER_TEXT.linkedOwner : MESSENGER_TEXT.linkedPerson);
      }
    }
    if (!await mayAsk(inbound.message)) return deps.log(`[discord-bot] ${eventId} not_on_the_list`);
    const message = await located(messenger, inbound);
    if (inbound.isForwarded) return tell(message, MESSENGER_TEXT.forwarded);
    if (message.words === '' && !message.files && !message.quote?.text) return tell(message, MESSENGER_TEXT.help);
    checked.add(eventId);
    try {
      await door.receive(message);
    } finally {
      checked.delete(eventId);
    }
  }

  /** Keeps the lists of the setup as they are in the servers. */
  function noteServer(ref: ManagedBotMessengerRef, name: string, data: DiscordObject): void {
    const server = discordId(data[name === 'GUILD_CREATE' || name === 'GUILD_DELETE' ? 'id' : 'guild_id']);
    if (server === null) return;
    const roleOf = (entry: DiscordObject, label: string): { id: string; label: string } | null => {
      const role = namedInServer(entry);
      // Everybody in the server has the first one, and the others belong to apps.
      return role === null || role.id === server || entry['managed'] === true ? null : { id: discordRoleId(server, role.id), label: `@${discordLine(role.name, 60)} (${label})` };
    };
    const channelIn = (entry: DiscordObject, label: string): { id: string; label: string } | null => {
      const channel = CHANNEL_TYPES.includes(entry['type']) ? namedInServer(entry) : null;
      return channel && { id: `${server}/${channel.id}`, label: `#${discordLine(channel.name, 60)} (${label})` };
    };
    const all = <T>(entries: unknown, read: (entry: DiscordObject) => T | null): T[] => (Array.isArray(entries) ? entries.filter(isDiscordObject) : []).flatMap((entry) => read(entry) ?? []);
    switch (name) {
      case 'GUILD_CREATE': {
        if (data['unavailable'] === true) return;
        const label = discordLine(data['name'], 60) || server;
        return setManagedBotMessengerServer(ref, server, { label, channels: all(data['channels'], (entry) => channelIn(entry, label)).slice(0, CHANNELS_MAX), roles: all(data['roles'], (entry) => roleOf(entry, label)) }, now());
      }
      // `unavailable` is a failure at Discord, and the bot is still in the server.
      case 'GUILD_DELETE': return data['unavailable'] === true ? undefined : setManagedBotMessengerServer(ref, server, null, now());
      case 'GUILD_ROLE_CREATE': case 'GUILD_ROLE_UPDATE': {
        const role = isDiscordObject(data['role']) ? roleOf(data['role'], nameOfServer(ref, server)) : null;
        return role === null ? undefined : noteManagedBotMessengerRole(ref, role.id, role.label);
      }
      case 'GUILD_ROLE_DELETE': {
        const role = discordId(data['role_id']);
        return role === null ? undefined : noteManagedBotMessengerRole(ref, discordRoleId(server, role), null);
      }
      case 'CHANNEL_CREATE': case 'CHANNEL_UPDATE': {
        const channel = channelIn(data, nameOfServer(ref, server));
        return channel === null ? undefined : noteManagedBotMessengerPlace(ref, channel.id, channel.label, now());
      }
      case 'CHANNEL_DELETE': {
        const channel = discordId(data['id']);
        return channel === null ? undefined : noteManagedBotMessengerPlace(ref, `${server}/${channel}`, null, now());
      }
    }
  }

  const lookedAtMs = new Map<string, number>();
  /** Somebody can lose a role while a bot works for them. So the roles are looked at between their messages too. */
  async function lookAgain(ref: ManagedBotMessengerRef): Promise<void> {
    const { installationId } = ref;
    if (now() - (lookedAtMs.get(installationId) ?? 0) < ROLES_AGAIN_MS) return;
    lookedAtMs.set(installationId, now());
    for (const person of peopleWithRoleGrant(ref, now())) await lookAt(ref, person, null).catch(() => deps.log(`[discord-bot] ${installationId} roles_unread`));
  }

  async function receive({ messenger, token, receiver, signal, renew, arrived }: MessengerReceiving): Promise<void> {
    const session = readDiscordSession(messenger.cursor);
    const save = (at: DiscordSession | null, event: string | null = null, isStale = false): boolean => finishManagedBotMessengerEvent(messenger, receiver, { event, cursor: JSON.stringify(at), isStale }, now());

    async function onEvent(name: string, data: DiscordObject, at: DiscordSession): Promise<void> {
      if (name === 'READY' || name === 'RESUMED') {
        arrived();
        save(at);
        return;
      }
      if (name !== 'MESSAGE_CREATE') return noteServer(messenger, name, data);
      const inbound = readDiscordMessage(data, messenger);
      if (inbound === null) return;
      const { eventId, sentAtMs } = inbound.message;
      if (isManagedBotMessengerEventSeen(messenger, eventId)) return;
      if (!renew()) throw new MessengerError('offline', 'another process receives now');
      let isStale = now() - sentAtMs > MESSENGER_STALE_MS;
      if (!isStale) {
        const key = `${messenger.installationId}:${eventId}`;
        try {
          await take(messenger, inbound);
        } catch (error) {
          // The next connection resumes before this message. Where the bot may not look, it could not answer either.
          const isRefused = error instanceof MessengerError && error.code === 'refused';
          if (error instanceof MessengerError && !isRefused) throw error;
          const tries = (failures.get(key) ?? 0) + 1;
          if (!isRefused && tries < TRIES_MAX) {
            failures.set(key, tries);
            throw error;
          }
          isStale = true;
        }
        failures.delete(key);
      }
      if (isStale) deps.log(`[discord-bot] ${eventId} skipped`);
      if (!save(at, eventId, isStale)) throw new MessengerError('offline', 'another process receives now');
    }

    const next = await discordGateway({
      token, session, url: session?.url ?? await api.gateway(token), connect: deps.connect, signal, onEvent,
      onBeat(at) {
        if (!renew()) return false;
        save(at);
        void lookAgain(messenger);
        return true;
      },
    });
    save(next);
  }

  const receivers = messengerReceivers('discord', receive, deps);
  let close: (() => void) | null = null;

  return {
    provider: 'discord',
    door,
    start() {
      if (close !== null) return;
      const closings = [door.register(), registerChatRooms('discord', door.rooms)];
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
    inspect: async (token) => ({ identity: await api.me(token), webhook: null }),
    removeWebhook: async () => undefined,
    linkOf: ({ installationId }) => `https://discord.com/users/${installationId}`,
    async tellPerson(ref, person, id, text) {
      const chat = await withToken(ref, (token) => api.openDirect(token, person));
      await door.tell({ installationId: ref.installationId, eventId: id, place: chat, thread: '', isDirect: true, to: { chat, topic: null, replyTo: null } }, text);
    },
  };
}
