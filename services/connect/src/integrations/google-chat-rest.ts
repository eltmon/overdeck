/**
 * The calls to the Google Chat API (PAN-7717 WI-3): one checked call becomes one request, and each
 * answer of Google one outcome. Web APIs only.
 *
 * This module knows no permissions and reads no storage; google-chat-install.ts checks every call first,
 * because the app's token reaches the spaces of every customer. Google also lets an app change every
 * message of that app, so a message is named by a digest of the connection, the space and the machine's
 * `postId` (D-3): no machine can name, or repeat, a message of another connection.
 *
 * A file (PAN-7891) is read in pieces, because one frame to a machine has to stay small. Its bytes pass
 * through and are never kept. A file of an answer goes the other way as a card with a link (PAN-8329), because Google
 * refuses the files of our app (docs/GOOGLE-CHAT-LIVE-CHECK.md).
 *
 * No failure here carries a token, a text or an answer of Google. Nothing here throws.
 */
import { CHAT_FILE_LIMITS } from '../../../../packages/contracts/src/chat-files.ts';
import type { IntegrationChatCall, IntegrationChatCard, IntegrationChatMessage, IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { googleChatThreadKey } from '../../../../packages/contracts/src/google-chat.ts';
import type { Deps } from '../env.ts';
import { readCapped } from '../inbox-intake.ts';
import { sha256Hex } from '../inbox.ts';
import { fetchWithTimeout } from '../push/http.ts';
import type { ServiceAccount } from '../push/service-account.ts';
import { GoogleTokenCache } from '../push/service-account.ts';
import { GOOGLE_CHAT_PATHS, plain } from './google-chat-api.ts';
import { SHARED_FILE_KEPT_MS, sizeText } from './google-chat-shared-file.ts';
import { googleJson } from './google-id-token.ts';
import { isObject } from './install-base.ts';
import { cleanName } from './linear-routes.ts';

export const CHAT_API = 'https://chat.googleapis.com/v1/';
export const CHAT_SCOPE = 'https://www.googleapis.com/auth/chat.bot';
const PEOPLE_PAGE_SIZE = '1000';
/** A piece takes longer than a JSON answer. */
const MEDIA_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_SECONDS = 2;
const MAX_RETRY_SECONDS = 3_600;

/** Access tokens per `deps`: one cache per isolate, a new one per test. */
const caches = new WeakMap<Deps, GoogleTokenCache>();

export interface ChatRest {
  readonly deps: Deps;
  readonly account: ServiceAccount;
  readonly publicBaseUrl: string;
  /** The connection that calls. */
  readonly workspaceId: string;
}

/** What a post shows: a text, a card, or the link to one shared file, out of a ticket (PAN-8329). */
export type PostContent = IntegrationChatMessage | { readonly kind: 'link'; readonly name: string; readonly size: number; readonly url: string };

/**
 * `gone` is a 403 and `missing` a 404: what they mean depends on the call. `unavailable` is trouble on
 * Google's side or in our own Google project, and worth a retry.
 */
export type ChatFailure =
  | { readonly ok: false; readonly reason: 'gone' | 'missing' | 'refused' | 'unavailable' }
  | { readonly ok: false; readonly reason: 'try_later'; readonly retryAfterSeconds: number };
export type Outcome<T> = ({ readonly ok: true } & T) | ChatFailure;

/** Posts one message. Repeating it with the same `postId` returns the message that is already there. */
export async function postMessage(rest: ChatRest, call: Omit<Extract<IntegrationChatCall, { op: 'post' }>, 'message'> & { readonly message: PostContent }): Promise<Outcome<{ thread: string | null }>> {
  const digest = await messageDigest(rest, call.space, call.postId);
  const res = await request(rest, 'POST', `spaces/${call.space}/messages`, {
    requestId: digest,
    messageId: `client-${digest}`,
    // Google's default ignores the thread.
    ...(call.thread === null ? {} : { messageReplyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' }),
  }, {
    ...contentOf(rest, call.message),
    ...(call.message.kind === 'text' ? {} : { fallbackText: call.message.kind === 'card' ? call.message.card.title : plain(call.message.name, 'File') }),
    ...(call.thread === null ? {} : { thread: { name: `spaces/${call.space}/threads/${call.thread}` } }),
    ...(call.viewer === null ? {} : { privateMessageViewer: { name: `users/${call.viewer}` } }),
  });
  if (res.ok) return { ok: true, thread: threadOf(call.space, res.body['thread']) };
  return res.reason === 'exists' ? { ok: true, thread: call.thread } : res;
}

/** Replaces the message that this connection posted with the same `postId`. */
export async function updateMessage(rest: ChatRest, call: Extract<IntegrationChatCall, { op: 'update' }>): Promise<Outcome<object>> {
  const digest = await messageDigest(rest, call.space, call.postId);
  const text = call.message.kind === 'text';
  const res = await request(rest, 'PATCH', `spaces/${call.space}/messages/client-${digest}`, {
    // `markupSyntax` counts through `text`; Google refuses it in the mask.
    updateMask: text ? 'text,cardsV2' : 'cardsV2',
  }, { ...contentOf(rest, call.message), ...(text ? { cardsV2: [] } : {}) });
  return res.ok ? { ok: true } : known(res);
}

const MARK_EMOJI = { seen: '👀', started: '👍' } as const;

/**
 * Puts the app's reaction on a message of a person (PAN-8485). Google lets an app do this only in its Developer Preview,
 * which our public app may not join, so today every answer is a refusal (docs/CONNECT-SERVICE.md).
 */
export async function addReaction(rest: ChatRest, call: Extract<IntegrationChatCall, { op: 'react' }>): Promise<Outcome<object>> {
  const res = await request(rest, 'POST', `spaces/${call.space}/messages/${call.message}/reactions`, {}, { emoji: { unicode: MARK_EMOJI[call.mark] } });
  return res.ok || res.reason === 'exists' ? { ok: true } : res;
}

/** Deletes the message that this connection posted with the same `postId`. */
export async function deleteMessage(rest: ChatRest, call: Extract<IntegrationChatCall, { op: 'delete' }>): Promise<Outcome<object>> {
  const res = await request(rest, 'DELETE', `spaces/${call.space}/messages/client-${await messageDigest(rest, call.space, call.postId)}`, {});
  return res.ok ? { ok: true } : known(res);
}

/** One page of the people in a space. */
export async function listPeople(rest: ChatRest, space: string, page: string | null): Promise<Outcome<{ people: IntegrationUser[]; nextPage: string | null }>> {
  const res = await request(rest, 'GET', `spaces/${space}/members`, {
    pageSize: PEOPLE_PAGE_SIZE,
    filter: 'member.type = "HUMAN"',
    ...(page === null ? {} : { pageToken: page }),
  });
  if (!res.ok) return known(res);
  const { memberships, nextPageToken } = res.body;
  return {
    ok: true,
    people: (Array.isArray(memberships) ? (memberships as unknown[]) : []).flatMap(personOf),
    nextPage: typeof nextPageToken === 'string' && nextPageToken !== '' ? nextPageToken : null,
  };
}

/** The space of the app's direct messages with one person; a 404 says that there is none. */
export async function findDirect(rest: ChatRest, person: string): Promise<Outcome<{ space: string }>> {
  const res = await request(rest, 'GET', 'spaces:findDirectMessage', { name: `users/${person}` });
  if (!res.ok) return known(res);
  const space = suffixOf(res.body['name'], 'spaces/');
  return space === null || googleChatThreadKey(space, null) === null ? { ok: false, reason: 'unavailable' } : { ok: true, space };
}

/**
 * One piece of an uploaded file, from `offset`, and the size of the whole file. A file above the limit
 * answers its size without any bytes. `resourceName` is Google's own name for it, out of a ticket.
 */
export async function downloadPiece(rest: ChatRest, resourceName: string, offset: number): Promise<Outcome<{ size: number; bytes: Uint8Array }>> {
  const { pieceBytes, fileBytes } = CHAT_FILE_LIMITS;
  const parts = resourceName.split('/');
  // An address loses these parts together with the one before, so it would name something else.
  if (parts.includes('.') || parts.includes('..')) return { ok: false, reason: 'refused' };
  const access = await accessOf(rest);
  if (access === null) return { ok: false, reason: 'unavailable' };

  const seen: { size: number | null; body: Uint8Array | null } = { size: null, body: null };
  // The body counts to the 20 seconds, so it is read inside.
  const readPiece: typeof fetch = async (input, init) => {
    const res = await rest.deps.fetch(input as string, init as RequestInit);
    seen.size = res.status === 206 ? sizeFrom(res.headers.get('Content-Range'), offset) : null;
    if (seen.size !== null && seen.size > fileBytes) {
      await res.body?.cancel();
      return res;
    }
    const read = await readCapped(res, pieceBytes);
    seen.body = read.ok ? read.body : null;
    return res;
  };
  let res: Response;
  try {
    res = await fetchWithTimeout(readPiece, `${CHAT_API}media/${parts.map(encodeURIComponent).join('/')}?alt=media`, {
      headers: { Authorization: `Bearer ${access.token}`, Range: `bytes=${offset}-${offset + pieceBytes - 1}` },
    }, MEDIA_TIMEOUT_MS);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  const { size, body } = seen;
  if (res.status === 206) {
    if (size !== null && size > fileBytes) return { ok: true, size, bytes: new Uint8Array(0) };
    if (size === null || body === null) return { ok: false, reason: 'refused' };
    // Less than was announced: the connection broke.
    return body.length === Math.min(pieceBytes, size - offset) ? { ok: true, size, bytes: body } : { ok: false, reason: 'unavailable' };
  }
  // Without a range this is the whole file, so it has to fit in one piece.
  if (res.status === 200) return offset === 0 && body !== null ? { ok: true, size: body.length, bytes: body } : { ok: false, reason: 'refused' };
  return known(failureOf(access, res, jsonOf(body)));
}

/** The size of the whole file, when the answer starts where it was asked to. */
function sizeFrom(contentRange: string | null, offset: number): number | null {
  const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(contentRange ?? '');
  const size = Number(range?.[2]);
  return range !== null && Number(range[1]) === offset && size > offset && Number.isSafeInteger(size) ? size : null;
}

function jsonOf(body: Uint8Array | null): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body ?? new Uint8Array(0)));
  } catch {
    return null;
  }
}

type RawFailure = ChatFailure | { readonly ok: false; readonly reason: 'exists' };

/** Only a post and a reaction can meet what already exists. */
function known(failure: RawFailure): ChatFailure {
  return failure.reason === 'exists' ? { ok: false, reason: 'refused' } : failure;
}

interface Access {
  readonly token: string;
  /** Google did not take it, so the next call asks for a new one. */
  readonly drop: () => void;
}

/** The app's access token; null when Google gives none. */
async function accessOf({ deps, account }: ChatRest): Promise<Access | null> {
  let tokens = caches.get(deps);
  if (tokens === undefined) caches.set(deps, (tokens = new GoogleTokenCache(CHAT_SCOPE, 'chat')));
  const cache = tokens;
  const access = await cache.get(account, deps.fetch, deps.now());
  return access.ok ? { token: access.token, drop: () => cache.drop(account.clientEmail) } : null;
}

async function request(
  rest: ChatRest,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  query: Readonly<Record<string, string>>,
  content?: unknown,
): Promise<{ readonly ok: true; readonly body: Record<string, unknown> } | RawFailure> {
  const body = content === undefined ? undefined : JSON.stringify(content);
  if (body !== undefined && new TextEncoder().encode(body).length > INTEGRATION_CHAT_LIMITS.messageBytes) return { ok: false, reason: 'refused' };

  const { deps } = rest;
  const access = await accessOf(rest);
  if (access === null) return { ok: false, reason: 'unavailable' };

  const params = Object.entries(query).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
  // The status counts even when the body is not JSON or does not arrive in time.
  const seen: { res: Response | null } = { res: null };
  const watched: Deps = { ...deps, fetch: async (input, init) => (seen.res = await deps.fetch(input as string, init as RequestInit)) };
  let answer: unknown = null;
  try {
    const { body: read } = await googleJson(watched, `${CHAT_API}${path}?${params}`, {
      method,
      headers: { Authorization: `Bearer ${access.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body }),
    });
    answer = read;
  } catch {
    // No object: judged below by the status alone.
  }
  if (seen.res?.status === 200 && isObject(answer)) return { ok: true, body: answer };
  return failureOf(access, seen.res, answer);
}

/** What an answer means that brought nothing; `res` is null when none came. */
function failureOf(access: Access, res: Response | null, answer: unknown): RawFailure {
  const status = res?.status ?? 0;
  if (status === 401) access.drop();
  if (status === 429) return { ok: false, reason: 'try_later', retryAfterSeconds: retrySeconds(res?.headers.get('Retry-After') ?? null) };
  if (!isObject(answer) || status === 200 || status === 401 || status >= 500) return { ok: false, reason: 'unavailable' };
  const error = errorIn(answer);
  if (status === 403) return { ok: false, reason: aboutOurProject(error) ? 'unavailable' : 'gone' };
  if (status === 404) return { ok: false, reason: 'missing' };
  return { ok: false, reason: status === 409 && error['status'] === 'ALREADY_EXISTS' ? 'exists' : 'refused' };
}

function errorIn(answer: unknown): Record<string, unknown> {
  return isObject(answer) && isObject(answer['error']) ? answer['error'] : {};
}

/** D-8: a 403 of the domain `googleapis.com` (API off, scope missing) says nothing about the space. */
function aboutOurProject(error: Record<string, unknown>): boolean {
  const details = error['details'];
  return Array.isArray(details) && details.some((detail) => isObject(detail) && detail['domain'] === 'googleapis.com');
}

function retrySeconds(header: string | null): number {
  const seconds = header !== null && /^\s*\d+\s*$/.test(header) ? Number(header) : 0;
  return seconds < 1 ? DEFAULT_RETRY_SECONDS : Math.min(seconds, MAX_RETRY_SECONDS);
}

async function messageDigest(rest: ChatRest, space: string, postId: string): Promise<string> {
  return (await sha256Hex(`${rest.workspaceId}\n${space}\n${postId}`)).slice(0, 32);
}

/** The text pinned to Markdown (D-11), the card, or the card of a file. The name of a file is a title as it is, like the title of every other card: without its underscores it would be another name. */
function contentOf(rest: ChatRest, message: PostContent): Record<string, unknown> {
  if (message.kind === 'text') return { text: message.text, markupSyntax: 'MARKUP_SYNTAX_MARKDOWN' };
  return message.kind === 'card' ? cardOf(message.card.title, widgetsOf(rest, message.card)) : cardOf(message.name, [
    { textParagraph: { text: `${sizeText(message.size)}. Everybody who has this link can download the file for ${SHARED_FILE_KEPT_MS / 86_400_000} days.` } },
    { buttonList: { buttons: [{ text: 'Download', onClick: { openLink: { url: message.url } } }] } },
  ]);
}

function cardOf(title: string, widgets: unknown[]): Record<string, unknown> {
  return { cardsV2: [{ cardId: 'overdeck', card: { header: { title }, sections: [{ widgets }] } }] };
}

function widgetsOf(rest: ChatRest, card: IntegrationChatCard): unknown[] {
  const widgets: unknown[] = [{ textParagraph: { text: cardText(card.text) } }];
  if (card.input !== null) widgets.push({ textInput: { name: 'overdeckInput', label: card.input.label, type: 'MULTIPLE_LINE' } });
  if (card.buttons.length > 0) widgets.push({ buttonList: { buttons: card.buttons.map((button) => buttonOf(rest, button)) } });
  return widgets;
}

/** A click comes back as an event with these parameters; `readGoogleChatEvent` reads them. An add-on names its full address. */
function buttonOf(rest: ChatRest, button: IntegrationChatCard['buttons'][number]): unknown {
  return {
    text: button.label,
    onClick: {
      action: {
        function: `${rest.publicBaseUrl}${GOOGLE_CHAT_PATHS.events}`,
        parameters: [{ key: 'overdeckInstall', value: rest.workspaceId }, { key: 'overdeckValue', value: button.value }],
      },
    },
  };
}

/** Google reads a card's text as HTML. */
function cardText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
}

function threadOf(space: string, thread: unknown): string | null {
  const id = isObject(thread) ? suffixOf(thread['name'], `spaces/${space}/threads/`) : null;
  return id === null || googleChatThreadKey(space, id) === null ? null : id;
}

function personOf(membership: unknown): IntegrationUser[] {
  const member = isObject(membership) && membership['state'] === 'JOINED' ? membership['member'] : null;
  if (!isObject(member) || member['type'] !== 'HUMAN') return [];
  const id = suffixOf(member['name'], 'users/');
  const name = member['displayName'];
  return id !== null && /^\d{1,64}$/.test(id) ? [{ id, name: cleanName(typeof name === 'string' ? name : '', 'Google user') }] : [];
}

function suffixOf(value: unknown, prefix: string): string | null {
  return typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : null;
}
