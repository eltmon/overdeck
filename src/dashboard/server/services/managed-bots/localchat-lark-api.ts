/**
 * PAN-8196: the calls that Overdeck makes to the open platform of Feishu or Lark, and what its events say. See
 * docs/managed-bots/localchat.md.
 *
 * The two are separate services with the same calls. Each has its own host here, and an app of one does not exist in the other.
 *
 * A post has a `uuid`, and the service makes no second post with the same one within an hour. So a post without an answer is sent once
 * more at once, and only when that gets no answer either nobody can say whether it arrived.
 */
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';

import { CHAT_FILE_LIMITS, chatFileFacts, chatFileRef, type ChatFileRef, type ManagedBotMessengerBinding, type ManagedBotMessengerCheckLine, type ManagedBotMessengerIdentity } from '@overdeck/contracts';

import { isHostResting } from '../../../../lib/network/outbound.js';
import { larkMarkdown } from './localchat-lark-text.js';
import { MESSENGER_LINK_CODE } from './messengers-adapter.js';
import { MessengerError, type MessengerAddress, type MessengerMessage } from './messengers-door.js';
import { messengerRequest, type MessengerRequest } from './messengers-http.js';

export type LarkRegion = 'feishu' | 'lark';
/** Where each service is. Nothing of one ever goes to the other. */
export const LARK_REGIONS: Readonly<Record<LarkRegion, { readonly label: string; readonly host: string; readonly links: string }>> = {
  feishu: { label: 'Feishu', host: 'open.feishu.cn', links: 'applink.feishu.cn' },
  lark: { label: 'Lark', host: 'open.larksuite.com', links: 'applink.larksuite.com' },
};

const LIMIT_MS = 15_000;
const FILE_LIMIT_MS = 60_000;
/** A new access token is made this long before the old one ends. */
const ACCESS_SPARE_MS = 5 * 60_000;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGES: readonly string[] = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
/** What can be looked at without a download. Everything else is a `stream`. */
const FILE_TYPES: Readonly<Record<string, string>> = { '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt' };

type Obj = Readonly<Record<string, unknown>>;
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const objOf = (value: unknown): Obj => (isObj(value) ? value : {});
const listOf = (value: unknown): readonly Obj[] => (Array.isArray(value) ? value.filter(isObj) : []);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
/** An id or a key of the service, which goes into addresses. */
const idOf = (value: unknown): string | null => (typeof value === 'string' && /^[\w-]{1,200}$/.test(value) ? value : null);
/** One line from outside without characters that nobody sees. */
const lineOf = (value: unknown, max = 100): string => textOf(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trim();

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A message that somebody replied to. */
export interface LarkQuoted {
  readonly text: string;
  /** Null: an app wrote it. */
  readonly writer: string | null;
}

export interface LarkApi {
  /** The app, its bot and its tenant as the service names them now. */
  identity(token: string): Promise<ManagedBotMessengerIdentity & { readonly binding: ManagedBotMessengerBinding }>;
  /** Where the app is to connect for its events, and how often it has to say that it is there. The address is a secret for a short time. */
  endpoint(token: string): Promise<{ readonly url: string; readonly pingMs: number }>;
  /** One page of the groups of the bot. `after` is the `next` of the page before; null for the first one, and `next` is null at the end. */
  groups(token: string, after: string | null): Promise<{ readonly groups: readonly { readonly id: string; readonly label: string }[]; readonly next: string | null }>;
  groupName(token: string, chat: string): Promise<string | null>;
  /** Null: the app may not read names. */
  personName(token: string, person: string): Promise<string | null>;
  quoted(token: string, message: string): Promise<LarkQuoted>;
  send(token: string, to: MessengerAddress, markdown: string): Promise<string>;
  sendFile(token: string, to: MessengerAddress, file: { readonly name: string; readonly bytes: Buffer }, signal: AbortSignal): Promise<string>;
  /** `emoji`: a name from the list of the service. */
  react(token: string, message: string, emoji: string): Promise<void>;
  deleteMessage(token: string, id: string): Promise<void>;
  file(token: string, ref: string): Promise<{ readonly bytes: Buffer } | { readonly why: 'not_loaded' }>;
  isResting(): boolean;
}

/** The access token is not known any more; a new one helps. */
const STALE_ACCESS: readonly unknown[] = [99_991_661, 99_991_663, 99_991_664, 99_991_665, 99_991_668, 99_991_671];
const BAD_APP: readonly unknown[] = [10_003, 10_014, 514];
const TOO_OFTEN: readonly unknown[] = [99_991_400, 230_020, 11_232, 11_233];
const TOO_LARGE: readonly unknown[] = [234_006, 230_025];
/** The message that is answered was taken back. */
const RECALLED = 'The message was taken back';

/** What the service said no to, as a code. Its own words are not passed on. */
function failureOf(label: string, { status, headers, body }: { readonly status: number; readonly headers: Headers; readonly body: Obj }, isWrite: boolean): MessengerError {
  const { code } = body;
  if (BAD_APP.includes(code) || STALE_ACCESS.includes(code)) return new MessengerError('unauthorized', `${label} does not accept this app id and app secret`);
  if (status === 429 || TOO_OFTEN.includes(code)) {
    const seconds = Number(headers.get('x-ogw-ratelimit-reset'));
    return new MessengerError('rate_limited', `${label} asked to slow down`, seconds > 0 ? seconds * 1_000 : null);
  }
  if (status >= 500) return isWrite ? new MessengerError('unsure', `${label} answered HTTP ${status}`) : new MessengerError('offline', `${label} answered HTTP ${status}`);
  if (status === 413 || TOO_LARGE.includes(code)) return new MessengerError('too-large', `${label} takes no file of this size`);
  if (code === 99_991_672 || code === 99_991_679) return new MessengerError('missing-permission', `The app has not the permission for this in ${label}`);
  return new MessengerError('refused', code === 230_011 ? RECALLED : `${label} refused the request`);
}

/** What the app needs, each by one of these permissions. */
const NEEDS: readonly { readonly label: string; readonly scopes: readonly string[] }[] = [
  { label: 'Read direct messages', scopes: ['im:message.p2p_msg:readonly', 'im:message.p2p_msg'] },
  { label: 'Read messages that mention it in groups', scopes: ['im:message.group_at_msg:readonly', 'im:message.group_at_msg'] },
  { label: 'Answer, and read the files of a message', scopes: ['im:message'] },
  { label: 'Send files', scopes: ['im:resource', 'im:resource:upload'] },
  { label: 'Show the names of its groups', scopes: ['im:chat:readonly', 'im:chat', 'im:chat:read'] },
  { label: 'Show the names of people', scopes: ['contact:user.base:readonly'] },
];
const READS_ALL = 'im:message.group_msg';

export function createLarkApi(region: LarkRegion, fetchFn: typeof fetch = fetch, now: () => number = Date.now): LarkApi {
  const { label, host, links } = LARK_REGIONS[region];
  /** Access tokens by app, in memory only. */
  const accesses = new Map<string, { readonly value: string; readonly untilMs: number }>();
  type How = Pick<MessengerRequest, 'method' | 'isWrite'> & Partial<MessengerRequest>;

  async function ask(path: string, how: How, input: Obj | FormData | null, access: string | null): Promise<{ readonly status: number; readonly headers: Headers; readonly body: Obj }> {
    const isForm = input instanceof FormData;
    const requestHeaders = { ...(access === null ? {} : { Authorization: `Bearer ${access}` }), ...(input === null || isForm ? {} : { 'Content-Type': 'application/json; charset=utf-8' }) };
    const { status, headers, bytes } = await messengerRequest(fetchFn, `https://${host}${path}`, { label, limitMs: LIMIT_MS, ...how, headers: requestHeaders, ...(input === null ? {} : { body: isForm ? input : JSON.stringify(input) }) });
    return { status, headers, body: objOf(parsed(bytes.toString('utf8'))) };
  }

  async function accessOf(token: string): Promise<string> {
    const known = accesses.get(token);
    if (known && known.untilMs > now()) return known.value;
    const [app_id, app_secret] = token.split(':');
    const answer = await ask('/open-apis/auth/v3/tenant_access_token/internal', { method: 'POST', isWrite: false }, { app_id, app_secret }, null);
    const { code, tenant_access_token: value, expire } = answer.body;
    if (code !== 0 || typeof value !== 'string' || typeof expire !== 'number') throw failureOf(label, answer, false);
    accesses.set(token, { value, untilMs: now() + expire * 1_000 - ACCESS_SPARE_MS });
    return value;
  }

  /** The whole answer of a call that worked. */
  async function call(token: string, path: string, how: How, input: Obj | FormData | null = null): Promise<Obj> {
    const answer = await ask(`/open-apis${path}`, how, input, await accessOf(token));
    if (answer.status < 300 && answer.body['code'] === 0) return answer.body;
    if (!STALE_ACCESS.includes(answer.body['code'])) throw failureOf(label, answer, how.isWrite);
    accesses.delete(token);
    const again = await ask(`/open-apis${path}`, how, input, await accessOf(token));
    if (again.status < 300 && again.body['code'] === 0) return again.body;
    throw failureOf(label, again, how.isWrite);
  }
  const get = async (token: string, path: string): Promise<Obj> => objOf((await call(token, path, { method: 'GET', isWrite: false }))['data']);

  async function post(token: string, { chat, replyTo }: MessengerAddress, msg_type: string, content: Obj, signal?: AbortSignal): Promise<string> {
    const input = { msg_type, content: JSON.stringify(content), uuid: randomUUID() };
    const how = { method: 'POST', isWrite: true, signal } as const;
    const send = (): Promise<Obj> => (replyTo === null
      ? call(token, `/im/v1/messages?receive_id_type=${chat.startsWith('ou_') ? 'open_id' : 'chat_id'}`, how, { receive_id: chat, ...input })
      : call(token, `/im/v1/messages/${replyTo}/reply`, how, input));
    let answer: Obj;
    try {
      answer = await send().catch((error: unknown) => {
        if (error instanceof MessengerError && error.code === 'unsure' && signal?.aborted !== true) return send();
        throw error;
      });
    } catch (error) {
      if (replyTo === null || !(error instanceof MessengerError) || error.message !== RECALLED) throw error;
      return post(token, { chat, topic: null, replyTo: null }, msg_type, content, signal);
    }
    const id = idOf(objOf(answer['data'])['message_id']);
    if (id === null) throw new MessengerError('unsure', `${label} did not say which message it made`);
    return id;
  }

  async function checksOf(token: string, isOn: boolean): Promise<readonly ManagedBotMessengerCheckLine[]> {
    const bot: ManagedBotMessengerCheckLine = { label: 'The bot is switched on for its company', isOk: isOn, hint: isOn ? null : 'Publish a version of the app in the developer console, and let an administrator release it.' };
    let granted: readonly unknown[];
    try {
      granted = listOf((await get(token, '/application/v6/scopes'))['scopes']).filter(({ grant_status }) => grant_status === 1).map(({ scope_name }) => scope_name);
    } catch (error) {
      if (!(error instanceof MessengerError) || (error.code !== 'refused' && error.code !== 'missing-permission')) throw error;
      return [bot, { label: `${label} does not say which permissions the app has`, isOk: false, hint: `It needs ${NEEDS.map(({ scopes }) => scopes[0]).join(', ')}.` }];
    }
    const needs = NEEDS.map(({ label: what, scopes }) => {
      const isOk = scopes.some((scope) => granted.includes(scope));
      return { label: what, isOk, hint: isOk ? null : `Add the permission ${scopes[0]} in the developer console, and publish a version of the app.` };
    });
    const readsAll = granted.includes(READS_ALL);
    return [bot, ...needs, ...(readsAll ? [{ label: `${label} sends it every message of its groups`, isOk: false, hint: `Overdeck acts only on messages that are for the bot. Take the permission ${READS_ALL} away, so that it does not get the others.` }] : [])];
  }

  return {
    async identity(token) {
      const bot = objOf((await call(token, '/bot/v3/info', { method: 'GET', isWrite: false }))['bot']);
      const self = idOf(bot['open_id']);
      const installationId = idOf(token.split(':')[0]);
      if (self === null || installationId === null) throw new MessengerError('refused', `${label} did not describe the bot`);
      const tenant = await get(token, '/tenant/v2/tenant/query').catch((error: unknown) => {
        if (!(error instanceof MessengerError) || error.code !== 'missing-permission') throw error;
        throw new MessengerError('missing-permission', `${label} does not say to which company this app belongs. Add the permission tenant:tenant:readonly in the developer console, publish a version of the app, and try again.`);
      });
      const { tenant_key, name } = objOf(tenant['tenant']);
      const account = idOf(tenant_key);
      if (account === null) throw new MessengerError('refused', `${label} did not name the company of the app`);
      const botName = lineOf(bot['app_name']) || installationId;
      return {
        provider: region, installationId, username: `@${botName}`, name: botName, link: `https://${links}/client/bot/open?appId=${installationId}`,
        binding: { account: { id: account, label: lineOf(name) || account }, self }, checks: await checksOf(token, bot['activate_status'] === 2),
      };
    },

    async endpoint(token) {
      const [AppID, AppSecret] = token.split(':');
      const answer = await ask('/callback/ws/endpoint', { method: 'POST', isWrite: false }, { AppID, AppSecret }, null);
      const { code, data } = answer.body;
      if (code === 1_000_040_350) throw new MessengerError('other-receiver', `Too many programs receive for this app in ${label}`);
      if (code === 1 || code === 1_000_040_343) throw new MessengerError('offline', `${label} takes no connection now`);
      if (code !== 0) throw failureOf(label, answer, false);
      const url = textOf(objOf(data)['URL']);
      if (!URL.canParse(url) || new URL(url).protocol !== 'wss:') throw new MessengerError('refused', `${label} did not say where to connect`);
      const seconds = objOf(objOf(data)['ClientConfig'])['PingInterval'];
      return { url, pingMs: (typeof seconds === 'number' && seconds > 0 ? seconds : 120) * 1_000 };
    },

    async groups(token, after) {
      const { items, has_more, page_token } = await get(token, `/im/v1/chats?page_size=100${after === null ? '' : `&page_token=${encodeURIComponent(after)}`}`);
      const groups = listOf(items).flatMap(({ chat_id, name }) => {
        const id = idOf(chat_id);
        return id === null ? [] : [{ id, label: lineOf(name) || id }];
      });
      return { groups, next: has_more === true && typeof page_token === 'string' && page_token !== '' ? page_token : null };
    },

    groupName: async (token, chat) => lineOf((await get(token, `/im/v1/chats/${chat}`))['name']) || null,

    personName: async (token, person) => lineOf(objOf((await get(token, `/contact/v3/users/${person}?user_id_type=open_id`))['user'])['name']) || null,

    async quoted(token, message) {
      const [item = {}] = listOf((await get(token, `/im/v1/messages/${message}?user_id_type=open_id`))['items']);
      const sender = objOf(item['sender']);
      const { text } = readContent(textOf(item['msg_type']), textOf(objOf(item['body'])['content']), message);
      return { text: withNames(text, listOf(item['mentions']).map((mention) => ({ key: textOf(mention['key']), name: lineOf(mention['name']) }))), writer: sender['sender_type'] === 'user' ? idOf(sender['id']) : null };
    },

    send: (token, to, markdown) => post(token, to, 'post', { en_us: { content: [[{ tag: 'md', text: larkMarkdown(markdown) }]] } }),

    async sendFile(token, to, { name, bytes }, signal) {
      const extension = extname(name).toLowerCase();
      const isImage = IMAGES.includes(extension) && bytes.length <= IMAGE_MAX_BYTES;
      const form = new FormData();
      form.set(isImage ? 'image_type' : 'file_type', isImage ? 'message' : FILE_TYPES[extension] ?? 'stream');
      if (!isImage) form.set('file_name', name);
      form.set(isImage ? 'image' : 'file', new Blob([new Uint8Array(bytes)]), name);
      // Nobody sees what was only uploaded, so this can be tried again.
      const data = objOf((await call(token, isImage ? '/im/v1/images' : '/im/v1/files', { method: 'POST', isWrite: false, limitMs: FILE_LIMIT_MS, signal }, form))['data']);
      const key = idOf(data[isImage ? 'image_key' : 'file_key']);
      if (key === null) throw new MessengerError('refused', `${label} did not take the file`);
      return post(token, to, isImage ? 'image' : 'file', isImage ? { image_key: key } : { file_key: key }, signal);
    },

    async react(token, message, emoji) {
      await call(token, `/im/v1/messages/${message}/reactions`, { method: 'POST', isWrite: true }, { reaction_type: { emoji_type: emoji } });
    },

    async deleteMessage(token, id) {
      await call(token, `/im/v1/messages/${id}`, { method: 'DELETE', isWrite: true });
    },

    async file(token, ref) {
      const [message, type, key] = ref.split('/').map(idOf);
      if (!message || !key || (type !== 'image' && type !== 'file')) return { why: 'not_loaded' };
      const { status, bytes } = await messengerRequest(fetchFn, `https://${host}/open-apis/im/v1/messages/${message}/resources/${key}?type=${type}`, {
        label, method: 'GET', headers: { Authorization: `Bearer ${await accessOf(token)}` }, limitMs: FILE_LIMIT_MS, isWrite: false, maxBytes: CHAT_FILE_LIMITS.fileBytes,
      });
      return status === 200 ? { bytes } : { why: 'not_loaded' };
    },

    isResting: () => isHostResting(host),
  };
}

// ---- what an event says ----

interface Mention {
  /** How the text of the message names them: `@_user_1`. */
  readonly key: string;
  readonly name: string;
}

/** The words of a message with its mentions as keys, and its files. */
function readContent(type: string, content: string, messageId: string): { readonly text: string; readonly files: readonly ChatFileRef[] } {
  const body = objOf(parsed(content));
  const fileOf = (kind: 'image' | 'file', key: unknown, name: unknown, mime: string | null): ChatFileRef[] =>
    (idOf(key) === null ? [] : [chatFileRef({ name, type: mime, ref: `${messageId}/${kind}/${idOf(key)}` })]);
  switch (type) {
    case 'text': return { text: textOf(body['text']), files: [] };
    case 'image': return { text: '', files: fileOf('image', body['image_key'], 'image.png', null) };
    case 'file': case 'media': return { text: '', files: fileOf('file', body['file_key'], body['file_name'], null) };
    case 'audio': return { text: '', files: fileOf('file', body['file_key'], 'voice.opus', 'audio/ogg') };
    case 'post': {
      const lines = Array.isArray(body['content']) ? body['content'].map(listOf) : [];
      const files = lines.flat().flatMap((part) => (part['tag'] === 'img' ? fileOf('image', part['image_key'], 'image.png', null) : part['tag'] === 'media' ? fileOf('file', part['file_key'], null, null) : []));
      const text = lines.map((line) => line.map((part) => {
        if (part['tag'] === 'at') return textOf(part['user_id']);
        return part['tag'] === 'a' ? `${textOf(part['text'])} (${textOf(part['href'])})` : textOf(part['text']);
      }).join('')).join('\n');
      const title = lineOf(body['title'], 300);
      // The title comes last, because the name of a bot counts only at the beginning.
      return { text: title === '' ? text : `${text}\n(Title: ${title})`, files };
    }
    default: return { text: '', files: [] };
  }
}

/** The name of a person is never read as the name of a bot. */
const withNames = (text: string, mentions: readonly Mention[]): string =>
  text.replace(/@_user_\d+/g, (key) => `(${mentions.find((mention) => mention.key === key)?.name || 'somebody'})`);

/** A message, without what the service has to be asked for: the names, the group and the words that it replies to. */
export interface LarkMessage {
  readonly kind: 'message';
  readonly message: Omit<MessengerMessage, 'placeLabel' | 'thread'>;
  readonly messageId: string;
  /** The first message of its chain; null when it begins one. */
  readonly root: string | null;
  /** The thread as the service names it. */
  readonly topic: string | null;
  readonly repliesTo: string | null;
  readonly isMentioned: boolean;
  readonly isForwarded: boolean;
  /** Counts only in a direct message. */
  readonly code: string | null;
}

export type LarkInbound =
  | LarkMessage
  /** The bot was added to a group, or is not in it any more (`label` null). */
  | { readonly kind: 'place'; readonly eventId: string; readonly place: string; readonly label: string | null }
  /** It belongs to another app or another company, so nobody here may read it. */
  | { readonly kind: 'foreign' };

/** What an event is for Overdeck; null for everything that is not for the bot. Nothing here trusts the words of a message. */
export function readLarkEvent(payload: unknown, region: LarkRegion, installationId: string, { account, self }: ManagedBotMessengerBinding): LarkInbound | null {
  const [header, event] = [objOf(objOf(payload)['header']), objOf(objOf(payload)['event'])];
  // The service says for whom an event is. The ids of chats, threads and messages alone say nothing: another company can have the same.
  if (header['app_id'] !== installationId || header['tenant_key'] !== account.id) return { kind: 'foreign' };
  const eventId = idOf(header['event_id']);
  switch (header['event_type']) {
    case 'im.chat.member.bot.added_v1': case 'im.chat.member.bot.deleted_v1': case 'im.chat.disbanded_v1': {
      const place = idOf(event['chat_id']);
      const isThere = header['event_type'] === 'im.chat.member.bot.added_v1';
      return place === null || eventId === null ? null : { kind: 'place', eventId: `event:${eventId}`, place, label: isThere ? lineOf(event['name']) || place : null };
    }
    case 'im.message.receive_v1': break;
    default: return null;
  }

  const [sender, message] = [objOf(event['sender']), objOf(event['message'])];
  const [person, messageId, chat] = [idOf(objOf(sender['sender_id'])['open_id']), idOf(message['message_id']), idOf(message['chat_id'])];
  // Another bot, or this one itself, is nobody who can ask. Two bots would answer each other without an end.
  if (sender['sender_type'] !== 'user' || sender['is_agent'] === true || person === null || person === self || messageId === null || chat === null) return null;
  // A group can have people of other companies. They are strangers, whatever they write or quote.
  if (sender['tenant_key'] !== account.id) return { kind: 'foreign' };
  const isDirect = message['chat_type'] === 'p2p';
  const sentAtMs = Number(message['create_time']);
  if ((!isDirect && message['chat_type'] !== 'group') || !Number.isSafeInteger(sentAtMs) || sentAtMs <= 0) return null;

  const type = textOf(message['message_type']);
  const { text, files } = readContent(type, textOf(message['content']), messageId);
  const mentions = listOf(message['mentions']).map((mention) => ({ key: textOf(mention['key']), name: lineOf(mention['name']), isOwn: objOf(mention['id'])['open_id'] === self }));
  const isMentioned = mentions.some(({ isOwn }) => isOwn);
  const own = new Set(mentions.filter(({ isOwn }) => isOwn).map(({ key }) => key));
  const first = /^\s*(@_user_\d+)[,:]?/.exec(text);
  const rest = first !== null && own.has(first[1]!) ? text.slice(first[0].length) : text;
  const words = withNames(rest.replace(/@_user_\d+/g, (key) => (own.has(key) ? '' : key)), mentions).trim();
  const topic = idOf(message['thread_id']);
  return {
    kind: 'message', messageId, topic, root: idOf(message['root_id']), repliesTo: idOf(message['parent_id']), isMentioned, isForwarded: type === 'merge_forward', code: isDirect ? MESSENGER_LINK_CODE.exec(text)?.[1] ?? null : null,
    message: {
      provider: region, installationId, eventId: `msg:${messageId}`, sentAtMs, person: { id: person, label: person }, place: chat, server: null, isDirect,
      to: { chat, topic: null, replyTo: isDirect && topic === null ? null : messageId }, words, isReply: !isDirect && !isMentioned, ...chatFileFacts(files.length, files),
    },
  };
}
