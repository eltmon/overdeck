/**
 * PAN-8195: the calls that Overdeck makes to the Bot API of Telegram, and what its updates say. See docs/managed-bots/messengers.md.
 *
 * `updates` asks with the offset of the last stored update. Telegram forgets everything before that offset, so the call after a
 * message was stored is what acknowledges it. `removeWebhook` is the one call that takes something away from another program, and
 * only the setup makes it, after the operator confirmed it.
 */
import { CHAT_FILE_LIMITS, chatFileFacts, chatFileRef, type ChatFileRef, chatQuote, type ManagedBotMessengerCheckLine, type ManagedBotMessengerIdentity } from '@overdeck/contracts';

import { isHostResting } from '../../../../lib/network/outbound.js';
import { MessengerError, type MessengerMessage } from './messengers-door.js';
import { messengerRequest, type MessengerRequest } from './messengers-http.js';
import { telegramHtml } from './messengers-telegram-text.js';

const HOST = 'api.telegram.org';
const LABEL = 'Telegram';
const LIMIT_MS = 15_000;
const FILE_LIMIT_MS = 60_000;
/** How long Telegram holds a request open until a message comes. */
export const TELEGRAM_POLL_SECONDS = 50;

type Obj = Readonly<Record<string, unknown>>;
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const idOf = (value: unknown): string | null => (Number.isSafeInteger(value) ? String(value) : null);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
/** One line from outside without characters that nobody sees. */
const lineOf = (value: unknown, max = 100): string => textOf(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trim();

export interface TelegramApi {
  me(token: string): Promise<ManagedBotMessengerIdentity>;
  /** Null: none is set. */
  webhook(token: string): Promise<{ readonly host: string; readonly pending: number } | null>;
  removeWebhook(token: string): Promise<void>;
  updates(token: string, offset: number | null, signal: AbortSignal): Promise<readonly Obj[]>;
  sendMessage(token: string, to: TelegramTarget, markdown: string): Promise<string>;
  sendDocument(token: string, to: TelegramTarget, file: { readonly name: string; readonly bytes: Buffer; readonly words: string }, signal: AbortSignal): Promise<string>;
  /** The one reaction of the bot on a message; another one takes its place. */
  setMessageReaction(token: string, chat: string, message: string, emoji: string): Promise<void>;
  deleteMessage(token: string, to: TelegramTarget, id: string): Promise<void>;
  file(token: string, id: string): Promise<{ readonly bytes: Buffer } | { readonly why: 'too_big' | 'not_loaded' }>;
  isResting(): boolean;
}

export interface TelegramTarget {
  readonly chat: string;
  readonly topic: string | null;
  readonly replyTo: string | null;
}

/** What Telegram said no to, as a code. Its own words are not passed on. */
function failureOf(status: number, body: Obj, isWrite: boolean): MessengerError {
  const description = textOf(body['description']).toLowerCase();
  const after = isObj(body['parameters']) ? body['parameters']['retry_after'] : undefined;
  // A token that Telegram does not know gets 401, and one that is no token 404.
  if (status === 401 || (status === 404 && description === 'not found')) return new MessengerError('unauthorized', 'Telegram does not accept the token of this bot');
  if (status === 409) return description.includes('webhook') ? new MessengerError('webhook-set', 'Telegram sends the messages of this bot to a webhook') : new MessengerError('other-receiver', 'Another program receives the messages of this bot');
  if (status === 429) return new MessengerError('rate_limited', 'Telegram asked to slow down', typeof after === 'number' && after > 0 ? after * 1_000 : null);
  if (status >= 500) return isWrite ? new MessengerError('unsure', `Telegram answered HTTP ${status}`) : new MessengerError('offline', `Telegram answered HTTP ${status}`);
  if (status === 413 || /too (?:big|large)/.test(description)) return new MessengerError('too-large', 'Telegram takes no file of this size');
  return new MessengerError('refused', description.includes("can't parse entities") ? CANNOT_PARSE : `Telegram refused the request with HTTP ${status}`);
}
const CANNOT_PARSE = 'Telegram could not read the formatting';

export function createTelegramApi(fetchFn: typeof fetch = fetch): TelegramApi {
  async function call(token: string, method: string, input: Obj | FormData, how: Pick<MessengerRequest, 'isWrite'> & Partial<MessengerRequest>): Promise<unknown> {
    const isForm = input instanceof FormData;
    const { status, bytes } = await messengerRequest(fetchFn, `https://${HOST}/bot${token}/${method}`, {
      label: LABEL, method: 'POST', limitMs: LIMIT_MS, ...how, ...(isForm ? { body: input } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
    });
    let body: unknown;
    try {
      body = JSON.parse(bytes.toString('utf8'));
    } catch {
      body = {};
    }
    if (isObj(body) && body['ok'] === true) return body['result'];
    throw failureOf(status, isObj(body) ? body : {}, how.isWrite);
  }

  const targetOf = ({ chat, topic, replyTo }: TelegramTarget): Obj => ({
    chat_id: Number(chat), link_preview_options: { is_disabled: true },
    ...(topic === null ? {} : { message_thread_id: Number(topic) }),
    // The message that was asked can have been deleted.
    ...(replyTo === null ? {} : { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } }),
  });
  const messageId = (result: unknown): string => {
    const id = isObj(result) ? idOf(result['message_id']) : null;
    if (id === null) throw new MessengerError('unsure', 'Telegram did not say which message it made');
    return id;
  };

  return {
    async me(token) {
      const me = await call(token, 'getMe', {}, { isWrite: false });
      const id = isObj(me) ? idOf(me['id']) : null;
      const username = isObj(me) ? textOf(me['username']) : '';
      if (!isObj(me) || id === null || me['is_bot'] !== true || !/^\w{3,40}$/.test(username)) throw new MessengerError('refused', 'Telegram did not describe the bot');
      const readsAll = me['can_read_all_group_messages'] === true;
      const checks: ManagedBotMessengerCheckLine[] = [
        { label: 'Read direct messages and answer them', isOk: true, hint: null },
        { label: 'Can be added to groups', isOk: me['can_join_groups'] === true, hint: me['can_join_groups'] === true ? null : 'Send /setjoingroups to @BotFather if it should work in groups.' },
        {
          label: readsAll ? 'Telegram sends it every message of its groups' : 'In groups it gets only mentions, commands and replies to it', isOk: !readsAll,
          hint: readsAll ? 'Overdeck acts only on messages that are for the bot. Send /setprivacy to @BotFather and choose Enable, so that it does not get the others.' : null,
        },
      ];
      return { provider: 'telegram', installationId: id, username: `@${username}`, name: lineOf(me['first_name']) || username, link: `https://t.me/${username}`, checks, binding: null };
    },

    async webhook(token) {
      const info = await call(token, 'getWebhookInfo', {}, { isWrite: false });
      const url = isObj(info) ? textOf(info['url']) : '';
      if (url === '') return null;
      const pending = isObj(info) && typeof info['pending_update_count'] === 'number' ? info['pending_update_count'] : 0;
      // Its path often has a secret, so only the host is shown.
      return { host: URL.canParse(url) ? new URL(url).host : 'an address that cannot be read', pending };
    },

    async removeWebhook(token) {
      await call(token, 'deleteWebhook', { drop_pending_updates: false }, { isWrite: true });
    },

    async updates(token, offset, signal) {
      const result = await call(token, 'getUpdates', { ...(offset === null ? {} : { offset }), timeout: TELEGRAM_POLL_SECONDS, limit: 50, allowed_updates: ['message', 'my_chat_member'] }, { isWrite: false, isPatient: true, limitMs: (TELEGRAM_POLL_SECONDS + 15) * 1_000, signal });
      return Array.isArray(result) ? result.filter(isObj) : [];
    },

    async sendMessage(token, to, markdown) {
      const send = (input: Obj): Promise<unknown> => call(token, 'sendMessage', { ...targetOf(to), ...input }, { isWrite: true });
      try {
        return messageId(await send({ text: telegramHtml(markdown), parse_mode: 'HTML' }));
      } catch (error) {
        if (!(error instanceof MessengerError) || error.message !== CANNOT_PARSE) throw error;
        return messageId(await send({ text: markdown }));
      }
    },

    async sendDocument(token, to, { name, bytes, words }, signal) {
      const form = new FormData();
      for (const [key, value] of Object.entries(targetOf(to))) form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
      if (words !== '') form.set('caption', words.slice(0, 1_000));
      form.set('document', new Blob([new Uint8Array(bytes)]), name);
      return messageId(await call(token, 'sendDocument', form, { isWrite: true, limitMs: FILE_LIMIT_MS, signal }));
    },

    async setMessageReaction(token, chat, message, emoji) {
      await call(token, 'setMessageReaction', { chat_id: Number(chat), message_id: Number(message), reaction: [{ type: 'emoji', emoji }] }, { isWrite: true });
    },

    async deleteMessage(token, { chat }, id) {
      await call(token, 'deleteMessage', { chat_id: Number(chat), message_id: Number(id) }, { isWrite: true });
    },

    async file(token, id) {
      const info = await call(token, 'getFile', { file_id: id }, { isWrite: false });
      const path = isObj(info) ? textOf(info['file_path']) : '';
      if (isObj(info) && typeof info['file_size'] === 'number' && info['file_size'] > CHAT_FILE_LIMITS.fileBytes) return { why: 'too_big' };
      if (!/^[\w./-]{1,300}$/.test(path) || path.includes('..')) return { why: 'not_loaded' };
      const { status, bytes } = await messengerRequest(fetchFn, `https://${HOST}/file/bot${token}/${path}`, { label: LABEL, method: 'GET', limitMs: FILE_LIMIT_MS, isWrite: false, maxBytes: CHAT_FILE_LIMITS.fileBytes });
      return status === 200 ? { bytes } : { why: 'not_loaded' };
    },

    isResting: () => isHostResting(HOST),
  };
}

// ---- what an update says ----

export type TelegramInbound =
  /** A message, without its thread: that depends on what was said before. `repliesTo` is null where a topic or a direct chat is the thread. */
  | { readonly kind: 'message'; readonly message: Omit<MessengerMessage, 'thread'>; readonly topic: string | null; readonly repliesTo: string | null; readonly messageId: string; readonly isForwarded: boolean }
  /** Somebody opened the bot with a link that has a code. */
  | { readonly kind: 'code'; readonly code: string; readonly message: Omit<MessengerMessage, 'thread'> }
  /** The bot was added to a group, or is not in it any more (`label` null). */
  | { readonly kind: 'place'; readonly place: string; readonly label: string | null };

const START_CODE = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{20,64})\s*$/;
/** Topics have a thread, and the first topic of a forum has no id of its own. */
const GENERAL_TOPIC = 'general';

interface Address {
  /** The words without the mention of the bot at their beginning. */
  readonly words: string;
  readonly isMentioned: boolean;
}

/** Only what Telegram itself marked as a mention counts. */
function addressOf(text: string, entities: unknown, bot: TelegramBot): Address {
  let isMentioned = false;
  let begin = 0;
  let words = text;
  const own = bot.username.toLowerCase();
  for (const entity of Array.isArray(entities) ? entities.filter(isObj) : []) {
    const { type, offset, length, user } = entity;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) continue;
    const marked = text.slice(offset as number, (offset as number) + (length as number)).toLowerCase();
    const isCommand = type === 'bot_command' && offset === 0;
    const isOwn = (type === 'mention' && marked === own) || (type === 'bot_command' && marked.endsWith(own)) || (type === 'text_mention' && isObj(user) && idOf(user['id']) === bot.installationId);
    isMentioned ||= isOwn;
    if ((!isOwn && !isCommand) || text.slice(begin, offset as number).trim() !== '') continue;
    begin = (offset as number) + (length as number);
    // `/stop` is the one command that means something. Another one is only a way to call the bot.
    words = `${/^\/stop(?:@|$)/.test(marked) ? 'stop ' : ''}${text.slice(begin)}`;
  }
  return { words: words.trim(), isMentioned };
}

export interface TelegramBot {
  readonly installationId: string;
  /** With `@`. */
  readonly username: string;
}

function filesOf(message: Obj): readonly ChatFileRef[] {
  const { photo } = message;
  const picture = Array.isArray(photo) ? photo.filter(isObj).at(-1) : undefined;
  return [
    ...(picture === undefined ? [] : [chatFileRef({ name: 'photo.jpg', type: 'image/jpeg', size: picture['file_size'], ref: picture['file_id'] })]),
    ...['document', 'audio', 'video', 'voice', 'video_note'].flatMap((kind) => {
      const file = message[kind];
      return isObj(file) ? [chatFileRef({ name: file['file_name'] ?? null, type: file['mime_type'] ?? null, size: file['file_size'], ref: file['file_id'] })] : [];
    }),
  ];
}

/** What an update is for Overdeck; null for everything that is not for the bot. Nothing here trusts the words of a message. */
export function readTelegramUpdate(update: Obj, bot: TelegramBot): TelegramInbound | null {
  const member = update['my_chat_member'];
  if (isObj(member) && isObj(member['chat']) && isObj(member['new_chat_member'])) {
    const place = idOf(member['chat']['id']);
    if (place === null || member['chat']['type'] === 'private') return null;
    const isThere = ['member', 'administrator', 'restricted', 'creator'].includes(textOf(member['new_chat_member']['status']));
    return { kind: 'place', place, label: isThere ? lineOf(member['chat']['title']) || place : null };
  }
  const message = update['message'];
  if (!isObj(message) || !isObj(message['chat']) || !isObj(message['from'])) return null;
  const { chat, from } = message as { chat: Obj; from: Obj };
  const [place, person, messageId] = [idOf(chat['id']), idOf(from['id']), idOf(message['message_id'])];
  // A channel and an anonymous administrator write as a bot, so nobody knows who they are.
  if (place === null || person === null || messageId === null || from['is_bot'] !== false || isObj(message['sender_chat']) || typeof message['date'] !== 'number') return null;
  const isDirect = chat['type'] === 'private';
  if (!isDirect && chat['type'] !== 'group' && chat['type'] !== 'supergroup') return null;

  const text = textOf(message['text'] ?? message['caption']);
  const files = filesOf(message);
  if (text.trim() === '' && files.length === 0) return null;
  const { words, isMentioned } = addressOf(text, message['entities'] ?? message['caption_entities'], bot);
  const replied = isObj(message['reply_to_message']) && !isObj(message['reply_to_message']['forum_topic_created']) ? message['reply_to_message'] : null;
  const isToBot = replied !== null && isObj(replied['from']) && idOf(replied['from']['id']) === bot.installationId;
  if (!isDirect && !isMentioned && !isToBot) return null;
  // Somebody else's words are never a request of the person who forwards them.
  const isForwarded = isObj(message['forward_origin']);
  if (isForwarded && !isDirect) return null;

  const topic = message['is_topic_message'] === true ? idOf(message['message_thread_id']) : chat['is_forum'] === true ? GENERAL_TOPIC : null;
  const label = lineOf([from['first_name'], from['last_name']].map(textOf).join(' ')) || lineOf(from['username']) || person;
  const part = isObj(message['quote']) ? message['quote']['text'] : undefined;
  const repliedFrom = replied !== null && isObj(replied['from']) ? replied['from'] : null;
  const quote = isForwarded ? { quote: chatQuote(text, null) }
    : replied !== null && (!isToBot || part !== undefined) ? { quote: chatQuote(part ?? replied['text'] ?? replied['caption'], isToBot ? bot.username : lineOf(repliedFrom?.['first_name']) || null) } : {};
  const read: Omit<MessengerMessage, 'thread'> = {
    provider: 'telegram', installationId: bot.installationId, eventId: `msg:${place}:${messageId}`, sentAtMs: message['date'] * 1_000,
    person: { id: person, label }, place, placeLabel: isDirect ? 'Direct message' : lineOf(chat['title']) || place, server: null, isDirect,
    to: { chat: place, topic: topic === GENERAL_TOPIC ? null : topic, replyTo: isDirect ? null : messageId },
    words: isForwarded ? '' : words, isReply: !isDirect && !isMentioned, ...quote, ...chatFileFacts(files.length, files),
  };
  const code = isDirect ? START_CODE.exec(text)?.[1] : undefined;
  if (code !== undefined) return { kind: 'code', code, message: read };
  return { kind: 'message', message: read, topic, repliesTo: isDirect || topic !== null || replied === null ? null : idOf(replied['message_id']), messageId, isForwarded };
}
