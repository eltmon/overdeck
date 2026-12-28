/**
 * The four calls to the Google Chat API (PAN-7717 WI-3): one checked call becomes one request, and each
 * answer of Google one outcome. Web APIs only.
 *
 * This module knows no permissions and reads no storage; google-chat-install.ts checks every call first,
 * because the app's token reaches the spaces of every customer. Google also lets an app change every
 * message of that app, so a message is named by a digest of the connection, the space and the machine's
 * `postId` (D-3): no machine can name, or repeat, a message of another connection.
 *
 * No failure here carries a token, a text or an answer of Google. Nothing here throws.
 */
import type { IntegrationChatCall, IntegrationChatCard, IntegrationChatMessage, IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { googleChatThreadKey } from '../../../../packages/contracts/src/google-chat.ts';
import type { Deps } from '../env.ts';
import { sha256Hex } from '../inbox.ts';
import type { ServiceAccount } from '../push/service-account.ts';
import { GoogleTokenCache } from '../push/service-account.ts';
import { GOOGLE_CHAT_PATHS } from './google-chat-api.ts';
import { googleJson } from './google-id-token.ts';
import { isObject } from './install-base.ts';
import { cleanName } from './linear-routes.ts';

export const CHAT_API = 'https://chat.googleapis.com/v1/';
export const CHAT_SCOPE = 'https://www.googleapis.com/auth/chat.bot';
const PEOPLE_PAGE_SIZE = '1000';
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

/**
 * `gone` is a 403 and `missing` a 404: what they mean depends on the call. `unavailable` is trouble on
 * Google's side or in our own Google project, and worth a retry.
 */
export type ChatFailure =
  | { readonly ok: false; readonly reason: 'gone' | 'missing' | 'refused' | 'unavailable' }
  | { readonly ok: false; readonly reason: 'try_later'; readonly retryAfterSeconds: number };
type Outcome<T> = ({ readonly ok: true } & T) | ChatFailure;

/** Posts one message. Repeating it with the same `postId` returns the message that is already there. */
export async function postMessage(rest: ChatRest, call: Extract<IntegrationChatCall, { op: 'post' }>): Promise<Outcome<{ thread: string | null }>> {
  const digest = await messageDigest(rest, call.space, call.postId);
  const res = await request(rest, 'POST', `spaces/${call.space}/messages`, {
    requestId: digest,
    messageId: `client-${digest}`,
    // Google's default ignores the thread.
    ...(call.thread === null ? {} : { messageReplyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' }),
  }, {
    ...contentOf(rest, call.message),
    ...(call.message.kind === 'card' ? { fallbackText: call.message.card.title } : {}),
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

type RawFailure = ChatFailure | { readonly ok: false; readonly reason: 'exists' };

/** Only a post can meet a message that already exists. */
function known(failure: RawFailure): ChatFailure {
  return failure.reason === 'exists' ? { ok: false, reason: 'refused' } : failure;
}

async function request(
  rest: ChatRest,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  query: Readonly<Record<string, string>>,
  content?: unknown,
): Promise<{ readonly ok: true; readonly body: Record<string, unknown> } | RawFailure> {
  const body = content === undefined ? undefined : JSON.stringify(content);
  if (body !== undefined && new TextEncoder().encode(body).length > INTEGRATION_CHAT_LIMITS.messageBytes) return { ok: false, reason: 'refused' };

  const { deps, account } = rest;
  let tokens = caches.get(deps);
  if (tokens === undefined) caches.set(deps, (tokens = new GoogleTokenCache(CHAT_SCOPE, 'chat')));
  const access = await tokens.get(account, deps.fetch, deps.now());
  if (!access.ok) return { ok: false, reason: 'unavailable' };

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
  const status = seen.res?.status ?? 0;
  if (status === 401) tokens.drop(account.clientEmail);
  if (status === 429) return { ok: false, reason: 'try_later', retryAfterSeconds: retrySeconds(seen.res?.headers.get('Retry-After') ?? null) };
  if (!isObject(answer) || status === 401 || status >= 500) return { ok: false, reason: 'unavailable' };
  if (status === 200) return { ok: true, body: answer };
  const error = isObject(answer['error']) ? answer['error'] : {};
  if (status === 403) return { ok: false, reason: aboutOurProject(error) ? 'unavailable' : 'gone' };
  if (status === 404) return { ok: false, reason: 'missing' };
  return { ok: false, reason: status === 409 && error['status'] === 'ALREADY_EXISTS' ? 'exists' : 'refused' };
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

/** The text pinned to Markdown (D-11), or the card. */
function contentOf(rest: ChatRest, message: IntegrationChatMessage): Record<string, unknown> {
  return message.kind === 'text'
    ? { text: message.text, markupSyntax: 'MARKUP_SYNTAX_MARKDOWN' }
    : { cardsV2: [{ cardId: 'overdeck', card: { header: { title: message.card.title }, sections: [{ widgets: widgetsOf(rest, message.card) }] } }] };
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
