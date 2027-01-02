/**
 * PAN-8195: the calls that Overdeck makes to the API of Discord, and what its events say. See docs/managed-bots/messengers.md.
 *
 * Overdeck asks for no privileged intent. So in a server Discord gives it the words of a message only when the message mentions the
 * bot, and nobody else's words ever reach this computer.
 */
import { CHAT_FILE_LIMITS, chatFileFacts, chatFileRef, chatQuote, type ManagedBotMessengerIdentity } from '@overdeck/contracts';

import { isHostResting } from '../../../../lib/network/outbound.js';
import { MessengerError, type MessengerAddress, type MessengerMessage } from './messengers-door.js';
import { messengerRequest, type MessengerRequest } from './messengers-http.js';

const HOST = 'discord.com';
const LABEL = 'Discord';
const LIMIT_MS = 15_000;
const FILE_LIMIT_MS = 60_000;
/** Add reactions, view channels, send messages, send them in threads, attach files, read the history (for replies and reactions). */
const PERMISSIONS = [6n, 10n, 11n, 15n, 16n, 38n].reduce((all, bit) => all | (1n << bit), 0n);
/** Only from here Discord serves the files of a message. */
const FILE_HOSTS: readonly string[] = ['cdn.discordapp.com', 'media.discordapp.net'];
const SUPPRESS_EMBEDS = 1 << 2;

export type DiscordObject = Readonly<Record<string, unknown>>;
type Obj = DiscordObject;
export const isDiscordObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const isObj = isDiscordObject;
export const discordId = (value: unknown): string | null => (typeof value === 'string' && /^\d{15,20}$/.test(value) ? value : null);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
/** One line from outside without characters that nobody sees. */
export const discordLine = (value: unknown, max = 100): string => textOf(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trim();

export interface DiscordChannel {
  readonly name: string;
  /** The channel of a thread; null for a channel itself. */
  readonly parent: string | null;
}

export interface DiscordApi {
  me(token: string): Promise<ManagedBotMessengerIdentity>;
  /** Where the gateway is. Rejects when this bot began too many sessions today. */
  gateway(token: string): Promise<string>;
  /** The roles that somebody has in a server now. Null: they, or the bot, are not in it. */
  rolesOf(token: string, server: string, person: string): Promise<readonly string[] | null>;
  channel(token: string, id: string): Promise<DiscordChannel>;
  /** The direct chat with one person. */
  openDirect(token: string, person: string): Promise<string>;
  send(token: string, to: MessengerAddress, text: string): Promise<string>;
  sendFile(token: string, to: MessengerAddress, file: { readonly name: string; readonly bytes: Buffer; readonly words: string }, signal: AbortSignal): Promise<string>;
  react(token: string, channel: string, message: string, emoji: string): Promise<void>;
  deleteMessage(token: string, to: MessengerAddress, id: string): Promise<void>;
  file(url: string): Promise<{ readonly bytes: Buffer } | { readonly why: 'not_loaded' }>;
  isResting(): boolean;
}

/** What Discord said no to, as a code. Its own words are not passed on. */
function failureOf(status: number, body: Obj, isWrite: boolean): MessengerError {
  if (status === 401) return new MessengerError('unauthorized', 'Discord does not accept the token of this bot');
  if (status === 429) return new MessengerError('rate_limited', 'Discord asked to slow down', typeof body['retry_after'] === 'number' ? Math.ceil(body['retry_after'] * 1_000) : null);
  if (status >= 500) return isWrite ? new MessengerError('unsure', `Discord answered HTTP ${status}`) : new MessengerError('offline', `Discord answered HTTP ${status}`);
  if (status === 413 || body['code'] === 40_005) return new MessengerError('too-large', 'Discord takes no file of this size');
  return new MessengerError('refused', `Discord refused the request with HTTP ${status}`);
}

export function createDiscordApi(fetchFn: typeof fetch = fetch): DiscordApi {
  async function ask(token: string, path: string, how: Partial<MessengerRequest> & Pick<MessengerRequest, 'method' | 'isWrite'>, input?: Obj): Promise<{ readonly status: number; readonly body: unknown }> {
    const headers = { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (https://overdeck.ai, 1)', ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) };
    const { status, bytes } = await messengerRequest(fetchFn, `https://${HOST}/api/v10${path}`, { label: LABEL, limitMs: LIMIT_MS, ...how, headers, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
    try {
      return { status, body: JSON.parse(bytes.toString('utf8')) };
    } catch {
      return { status, body: {} };
    }
  }

  async function call(...[token, path, how, input]: Parameters<typeof ask>): Promise<Obj> {
    const { status, body } = await ask(token, path, how, input);
    if (status < 300 && isObj(body)) return body;
    throw failureOf(status, isObj(body) ? body : {}, how.isWrite);
  }
  const get = (token: string, path: string): Promise<Obj> => call(token, path, { method: 'GET', isWrite: false });

  const messageOf = ({ replyTo }: MessengerAddress, content: string): Obj => ({
    content, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [], replied_user: false },
    // The message that was asked can have been deleted.
    ...(replyTo === null ? {} : { message_reference: { message_id: replyTo, fail_if_not_exists: false } }),
  });
  const idOf = ({ id }: Obj): string => {
    const known = discordId(id);
    if (known === null) throw new MessengerError('unsure', 'Discord did not say which message it made');
    return known;
  };

  return {
    async me(token) {
      const [user, app] = [await get(token, '/users/@me'), await get(token, '/applications/@me')];
      const [id, appId, username] = [discordId(user['id']), discordId(app['id']), discordLine(user['username'])];
      if (id === null || appId === null || username === '' || user['bot'] !== true) throw new MessengerError('refused', 'Discord did not describe the bot');
      const isPublic = app['bot_public'] === true;
      return {
        provider: 'discord', installationId: id, username: `@${username}`, name: discordLine(app['name']) || username,
        link: `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot&permissions=${PERMISSIONS}`, binding: null,
        checks: [
          { label: 'Read direct messages and answer them', isOk: true, hint: null },
          { label: 'In servers it reads only messages that mention it', isOk: true, hint: null },
          { label: isPublic ? 'Anybody can add it to their server' : 'Only you can add it to a server', isOk: !isPublic, hint: isPublic ? 'Switch off Public Bot for it in the Discord Developer Portal.' : null },
        ],
      };
    },

    async gateway(token) {
      const body = await get(token, '/gateway/bot');
      const limit = isObj(body['session_start_limit']) ? body['session_start_limit'] : {};
      if (limit['remaining'] === 0) throw new MessengerError('rate_limited', 'Discord takes no new session now', typeof limit['reset_after'] === 'number' ? limit['reset_after'] : null);
      const url = textOf(body['url']);
      if (!isGateway(url)) throw new MessengerError('refused', 'Discord did not say where its gateway is');
      return url;
    },

    async rolesOf(token, server, person) {
      const { status, body } = await ask(token, `/guilds/${server}/members/${person}`, { method: 'GET', isWrite: false });
      if (status === 404 || status === 403) return null;
      if (status >= 300 || !isObj(body) || !Array.isArray(body['roles'])) throw failureOf(status < 300 ? 502 : status, isObj(body) ? body : {}, false);
      return body['roles'].filter((role): role is string => discordId(role) !== null);
    },

    async channel(token, id) {
      const body = await get(token, `/channels/${id}`);
      const isThread = body['type'] === 10 || body['type'] === 11 || body['type'] === 12;
      return { name: discordLine(body['name']) || id, parent: isThread ? discordId(body['parent_id']) : null };
    },

    async openDirect(token, person) {
      return idOf(await call(token, '/users/@me/channels', { method: 'POST', isWrite: false }, { recipient_id: person }));
    },

    async send(token, to, text) {
      return idOf(await call(token, `/channels/${to.chat}/messages`, { method: 'POST', isWrite: true }, messageOf(to, text)));
    },

    async sendFile(token, to, { name, bytes, words }, signal) {
      const form = new FormData();
      form.set('payload_json', JSON.stringify(messageOf(to, words.slice(0, 1_500))));
      form.set('files[0]', new Blob([new Uint8Array(bytes)]), name);
      return idOf(await call(token, `/channels/${to.chat}/messages`, { method: 'POST', isWrite: true, body: form, limitMs: FILE_LIMIT_MS, signal }));
    },

    async react(token, channel, message, emoji) {
      await call(token, `/channels/${channel}/messages/${message}/reactions/${encodeURIComponent(emoji)}/@me`, { method: 'PUT', isWrite: true });
    },

    async deleteMessage(token, { chat }, id) {
      await call(token, `/channels/${chat}/messages/${id}`, { method: 'DELETE', isWrite: true });
    },

    async file(url) {
      if (!URL.canParse(url) || new URL(url).protocol !== 'https:' || !FILE_HOSTS.includes(new URL(url).host)) return { why: 'not_loaded' };
      const { status, bytes } = await messengerRequest(fetchFn, url, { label: LABEL, method: 'GET', limitMs: FILE_LIMIT_MS, isWrite: false, maxBytes: CHAT_FILE_LIMITS.fileBytes });
      return status === 200 ? { bytes } : { why: 'not_loaded' };
    },

    isResting: () => isHostResting(HOST),
  };
}

/** An address that Discord names for its gateway. The token goes there, so it must be Discord's. */
export const isGateway = (url: string): boolean => URL.canParse(url) && new URL(url).protocol === 'wss:' && /(?:^|\.)discord\.gg$/.test(new URL(url).hostname);

// ---- what an event says ----

/** A message, without its place and its thread: Discord names only the channel, and has to be asked what that is. */
export interface DiscordInbound {
  readonly message: Omit<MessengerMessage, 'place' | 'placeLabel' | 'thread'>;
  readonly channel: string;
  readonly repliesTo: string | null;
  readonly isForwarded: boolean;
  /** The code of a link, which counts only in a direct message. */
  readonly code: string | null;
}

const CODE = /^\s*(?:link\s+)?([A-Za-z0-9_-]{32})\s*$/;
/** An id of Discord has the time in it. */
export const discordTimeOf = (id: string): number => Number((BigInt(id) >> 22n) + 1_420_070_400_000n);

/** What a message is for Overdeck; null when it is not for the bot. Nothing here trusts its words. */
export function readDiscordMessage(event: Obj, bot: { readonly installationId: string }): DiscordInbound | null {
  const { author, type } = event;
  const [id, channel, person] = [discordId(event['id']), discordId(event['channel_id']), isObj(author) ? discordId(author['id']) : null];
  // An ordinary message or a reply. A bot and a webhook are nobody who can ask.
  if (id === null || channel === null || person === null || !isObj(author) || author['bot'] === true || event['webhook_id'] !== undefined || (type !== 0 && type !== 19)) return null;
  const isDirect = event['guild_id'] === undefined;
  const server = discordId(event['guild_id']);
  if (!isDirect && server === null) return null;

  const mentions = Array.isArray(event['mentions']) ? event['mentions'].filter(isObj) : [];
  const content = textOf(event['content']);
  const own = new RegExp(`<@!?${bot.installationId}>`);
  const isMentioned = own.test(content);
  // Discord counts a reply to the bot as a mention when its writer left that switched on.
  if (!isDirect && !isMentioned && !mentions.some((user) => user['id'] === bot.installationId)) return null;

  const attachments = Array.isArray(event['attachments']) ? event['attachments'].filter(isObj) : [];
  const files = attachments.map(({ filename, content_type, size, url }) => chatFileRef({ name: filename, type: content_type, size, ref: url }));
  const nameOf = (user: Obj): string => discordLine(user['global_name']) || discordLine(user['username']);
  // The name of a person is never read as the name of a bot.
  const words = content.replace(new RegExp(`^\\s*<@!?${bot.installationId}>[,:]?`), '').replace(/<@!?(\d{15,20})>/g, (_all, user: string) => {
    const known = mentions.find((mention) => mention['id'] === user);
    return user === bot.installationId ? '' : `(${(known && nameOf(known)) || 'somebody'})`;
  }).trim();

  const reference = isObj(event['message_reference']) ? event['message_reference'] : null;
  const isForwarded = reference?.['type'] === 1;
  if (isForwarded && !isDirect) return null;
  if (words === '' && files.length === 0 && !isMentioned && !isForwarded) return null;
  const replied = !isForwarded && isObj(event['referenced_message']) ? event['referenced_message'] : null;
  const repliedFrom = replied !== null && isObj(replied['author']) ? replied['author'] : null;
  // The words that the bot itself wrote are in its chat.
  const isToBot = repliedFrom?.['id'] === bot.installationId;
  const member = isObj(event['member']) ? event['member'] : {};
  return {
    channel, isForwarded, repliesTo: isDirect || reference === null || isForwarded ? null : discordId(reference['message_id']), code: isDirect ? CODE.exec(content)?.[1] ?? null : null,
    message: {
      provider: 'discord', installationId: bot.installationId, eventId: `msg:${id}`, sentAtMs: discordTimeOf(id), person: { id: person, label: discordLine(member['nick']) || nameOf(author) || person }, server, isDirect,
      to: { chat: channel, topic: null, replyTo: isDirect ? null : id }, words, isReply: !isDirect && !isMentioned,
      ...(replied === null || isToBot ? {} : { quote: chatQuote(replied['content'] || undefined, repliedFrom && nameOf(repliedFrom) || null) }), ...chatFileFacts(files.length, files),
    },
  };
}
