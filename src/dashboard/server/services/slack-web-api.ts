/**
 * The machine's Slack Web API client (PAN-6601 WI-3): the posts Overdeck makes in a thread, the one
 * thread read a start may ask for, and the direct messages of questions and permission requests
 * (PAN-6602 WI-2).
 *
 * Each call runs inside `tokens.withToken('slack', teamId, …)` and goes through the network door:
 * - `post` is `chat.postMessage` in the thread. `text` is plain text: `&`, `<` and `>` are escaped
 *   here, so it can hold no link, mention or channel notice. `markdown` is sent as `markdown_text`,
 *   and the caller cleans it (`safeAnswer`); its single line breaks are marked here (`keepLineBreaks`),
 *   within Slack's limit. Buttons are a `section` and one `actions` block.
 * - `postLine` is `post` for one line of text that is changed later: it returns the message's `ts`, or null when
 *   Slack names none. `updateLine` is `chat.update` of that message, with empty `blocks`, because without them Slack
 *   may keep what it shows (PAN-8249).
 * - `react` is `reactions.add` on a person's message (PAN-8485). Slack's `already_reacted` counts as done.
 * - `postEphemeral` is `chat.postEphemeral`: only `user` sees it. Slack shows one in a thread only when the
 *   thread already has replies, so without `threadTs` it stands in the channel (PAN-7895).
 * - `readThread` is `conversations.replies`, at most 15 messages, earliest first, before a given time.
 *   Slack allows an unlisted app one such request a minute (D-11). It asks in the `foreground` lane,
 *   because low-data mode refuses the others and a person waits for the start.
 * - `readMessage` is the same method for one message (PAN-7881). It is `gone` when Slack says so.
 * - `channelName` is `conversations.info`, for the owner's card.
 * - `openDirect` is `conversations.open`. It returns the `D…` channel that the other two need, because
 *   `chat.update` refuses a user id.
 * - `postDirect` is `chat.postMessage` at the top level of that channel, and `updateDirect` is
 *   `chat.update`. Both always send `text` and `blocks`: an update without them would keep the old
 *   buttons. The details go in a preformatted `rich_text` element, because `mrkdwn` would hide the `*`
 *   and `_` of a command (D-11). `text` is what a notification shows, so it holds the headline only.
 * - `file` (PAN-7891) is `files.info` and then the download of one file. The address comes from that answer
 *   and never from a message, and the token goes to `files.slack.com` alone: no other host, no redirect.
 *   Without the right to read files Slack can answer a download with its sign-in page, so a page is
 *   refused unless the file is one.
 * - `postFiles` (PAN-8250) asks for an address for each file, sends the bytes there without the token, and then shares
 *   all of them in the thread with one call. That call is never repeated: when it has no answer, the files may stand
 *   in the channel, and Slack would show them twice. `comment` stands above them, and `hasPosted` finds it (PAN-8194).
 * - `listSlackMembers` (PAN-6603) is `users.list` for the allowlist's member picker, and
 *   `listSlackChannelMembers` (PAN-7895) keeps those that `conversations.members` names for one channel.
 *   `listSlackChannelMemberIds` (PAN-8410) gives every id of a channel, also those of people from other workspaces, whom
 *   `users.list` does not name, and `isOutsideSlackWorkspace` asks `users.info` about one of them.
 *   `listSlackChannels` is `users.conversations` for the channel defaults. They stand apart from
 *   `SlackWebApi`, which is what the request handler needs.
 *
 * Slack answers most failures with HTTP 200 and `ok: false`. A dead token (HTTP 401 or one of
 * `DEAD_TOKEN_ERRORS`) throws `ProviderUnauthorizedError`, so `withToken` retries once with a fresh
 * token. Every other failure is a `SlackApiError`: `rate_limited`, `unavailable` (Slack gave no
 * usable answer), `missing_scope` (a file or a reaction in a workspace that was connected before Overdeck asked for the right),
 * `unconfirmed` (nobody knows whether the files were shared) or
 * `refused` (Slack said no, and will again).
 *
 * The limit of 10 s, or 20 s for a download or an upload, covers the wait for the network door, the call and the body read. No error message
 * carries a token, a body or Slack's own error text. The connect Worker has its own client
 * (`services/connect/src/integrations/slack-api.ts`); the machine cannot import it.
 */
import { CHAT_FILE_LIMITS, type ChatFileRef } from '@overdeck/contracts';

import { SLACK_CHANNEL_ID_RE } from '../../../lib/config-yaml/integrations.js';
import { hostOf, outboundCall } from '../../../lib/network/outbound.js';
import { RequestTimeLimitError, unlessAborted, withRequestLimit } from '../../../lib/time-limit.js';
import { keepLineBreaks } from './answer-line-breaks.js';
import { ChatFileTryLater, type ChatFileLoader } from './chat-files.js';
import { ProviderUnauthorizedError, type IntegrationTokens } from './integration-tokens.js';
import { INTEGRATION_USER_ID_RE, isTransient, memberText, type LinearMember } from './linear-agent-api.js';

const SLACK_API_BASE = 'https://slack.com/api/';
/** The host the network door knows Slack by. */
export const SLACK_HOST = hostOf(SLACK_API_BASE);
/** Every Slack call from the machine is aborted after this long. */
export const SLACK_CALL_TIMEOUT_MS = 10_000;
/** The only host that gets the token for a download, and the bytes of an upload. */
const SLACK_FILE_HOST = 'files.slack.com';
export const SLACK_FILE_TIMEOUT_MS = 20_000;
/** What Slack returns at most to an unlisted app in one thread read. */
export const SLACK_THREAD_LIMIT = 15;
/** Slack's limit for `markdown_text`. */
export const SLACK_ANSWER_MAX_CHARS = 12_000;
/** Slack's limit for the text on a button. */
export const SLACK_BUTTON_LABEL_MAX = 75;

const DEAD_TOKEN_ERRORS: readonly unknown[] = ['invalid_auth', 'account_inactive', 'token_revoked', 'token_expired', 'not_authed'];
const RATE_LIMIT_ERRORS: readonly unknown[] = ['ratelimited', 'rate_limited'];
const NOT_FOUND_ERRORS: readonly unknown[] = ['thread_not_found', 'message_not_found'];
/** The methods whose right Overdeck asked for later: only for these has somebody something to press. */
const NEW_RIGHT_METHODS: readonly string[] = ['files.info', 'files.getUploadURLExternal', 'files.completeUploadExternal', 'reactions.add'];
const OUTAGE_ERRORS: readonly unknown[] = ['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'];

export type SlackApiErrorCode = 'rate_limited' | 'unavailable' | 'refused' | 'not_found' | 'missing_scope' | 'unconfirmed';

/** Fixed messages only: never a token, a body or Slack's error text. */
export class SlackApiError extends Error {
  constructor(
    readonly code: SlackApiErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SlackApiError';
  }
}

/** A failure that a later try may not meet: Slack's, or overdeck.ai's, which hands out the token. */
export function isSlackTransient(error: unknown): boolean {
  if (error instanceof SlackApiError) return error.code === 'rate_limited' || error.code === 'unavailable';
  return isTransient(error);
}

export interface SlackButton {
  readonly label: string;
  /** Comes back as the text of an `answer` command when a person clicks. */
  readonly value: string;
  readonly style?: 'primary' | 'danger';
}

export interface SlackDirectMessage {
  readonly headline: string;
  /** Shown as it is, in a fixed-width block. */
  readonly details: string | null;
  readonly buttons: readonly SlackButton[];
}

interface InThread {
  readonly channel: string;
  readonly threadTs: string;
}

/** A post without a thread is a new message of the channel (PAN-8348). */
interface InPlace {
  readonly channel: string;
  readonly threadTs: string | null;
}

export type SlackPost = InPlace & ({ readonly text: string; readonly buttons?: readonly SlackButton[] } | { readonly markdown: string });

export interface SlackThreadMessage {
  /** The Slack user id; null for a post that names no user. */
  readonly user: string | null;
  /** As Slack sent it, with its link and mention syntax. */
  readonly text: string;
  readonly ts: string;
  /** Posted by a bot, which in a thread that asked Overdeck is Overdeck itself. */
  readonly fromBot: boolean;
}

export interface SlackThread {
  readonly messages: readonly SlackThreadMessage[];
  /** Slack has more messages than it returned. */
  readonly more: boolean;
}

export type SlackFile =
  | { readonly bytes: Buffer; readonly name?: string; readonly type?: string }
  | { readonly why: 'too_big' | 'external' };

export interface SlackWebApi {
  post(teamId: string, message: SlackPost): Promise<void>;
  /** Resolves when all files stand in the thread, or in the channel. */
  postFiles(teamId: string, to: InPlace, files: readonly { readonly name: string; readonly bytes: Buffer }[], signal: AbortSignal, comment?: string): Promise<void>;
  /** Returns the message's `ts`; null when Slack names none, so that nobody posts it again. */
  postLine(teamId: string, message: InThread & { readonly text: string }): Promise<string | null>;
  /** Replaces the text of a message that `postLine` made. */
  updateLine(teamId: string, at: { readonly channel: string; readonly ts: string }, text: string): Promise<void>;
  /** Adds the app's reaction to a message; `name` is Slack's name of the emoji. */
  react(teamId: string, at: { readonly channel: string; readonly ts: string; readonly name: string }): Promise<void>;
  postEphemeral(teamId: string, message: { readonly channel: string; readonly threadTs: string | null; readonly user: string; readonly text: string }): Promise<void>;
  /** The thread's messages before the time `before` (a Slack `ts`), its root first. */
  readThread(teamId: string, thread: InThread & { readonly before: string }): Promise<SlackThread>;
  /** Whether the app has posted something with these words in the thread since `sinceMs`. Rejects when there is more than it can look at. */
  hasPosted(teamId: string, thread: InThread & { readonly words: string; readonly sinceMs: number }): Promise<boolean>;
  /** The text of one message as Slack has it now; null when it was deleted. */
  readMessage(teamId: string, message: InThread & { readonly ts: string }): Promise<string | null>;
  /** The channel's name without `#`; null when it has none. */
  channelName(teamId: string, channel: string): Promise<string | null>;
  /** One file of a message by its id, with the name and kind that Slack has for it. */
  file(teamId: string, id: string): Promise<SlackFile>;
  /** The channel id of the app's direct messages with `user`. */
  openDirect(teamId: string, user: string): Promise<string>;
  /** Returns the message's `ts`. */
  postDirect(teamId: string, channel: string, message: SlackDirectMessage): Promise<string>;
  /** Replaces the whole message, its buttons included. */
  updateDirect(teamId: string, at: { readonly channel: string; readonly ts: string }, message: SlackDirectMessage): Promise<void>;
}

export interface SlackWebApiDeps {
  readonly tokens: Pick<IntegrationTokens, 'withToken'>;
  readonly fetch?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

type SlackRequest =
  | { readonly write: true; readonly json: Record<string, unknown> }
  | { readonly write: false; readonly form: Record<string, string> };

/** One Web API call. Failure kinds are those of the module header. */
async function callSlack(fetchFn: typeof fetch, accessToken: string, method: string, request: SlackRequest): Promise<Record<string, unknown>> {
  const url = `${SLACK_API_BASE}${method}`;
  // Slack's read methods take a form, not JSON.
  const contentType = request.write ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded';
  const sent = request.write ? JSON.stringify(request.json) : new URLSearchParams(request.form).toString();
  let status: number;
  let text: string;
  try {
    ({ status, text } = await withRequestLimit('Slack Web API', SLACK_CALL_TIMEOUT_MS, (signal) =>
      outboundCall(url, { signal, write: request.write, lane: 'foreground' }, async () => {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': contentType, Authorization: `Bearer ${accessToken}` },
          body: sent,
          signal,
        });
        return { status: res.status, text: await res.text() };
      }),
    ));
  } catch (error) {
    throw new SlackApiError('unavailable', error instanceof RequestTimeLimitError ? 'Slack did not answer in time' : 'Slack could not be reached', { cause: error });
  }
  if (status === 401) throw new ProviderUnauthorizedError('Slack refused the integration access token');
  if (status === 429) throw new SlackApiError('rate_limited', 'Slack asked to slow down');
  if (status >= 500) throw new SlackApiError('unavailable', `Slack answered HTTP ${status}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // No cause: a JSON error's message quotes the body.
    throw new SlackApiError('unavailable', 'Slack answered a body that is not JSON');
  }
  if (isRecord(body) && (body['ok'] === true || body['error'] === 'already_reacted')) return body;
  const reason = isRecord(body) ? body['error'] : undefined;
  if (DEAD_TOKEN_ERRORS.includes(reason)) throw new ProviderUnauthorizedError('Slack refused the integration access token');
  if (RATE_LIMIT_ERRORS.includes(reason)) throw new SlackApiError('rate_limited', 'Slack asked to slow down');
  if (OUTAGE_ERRORS.includes(reason)) throw new SlackApiError('unavailable', 'Slack reported a failure of its own');
  if (reason === 'missing_scope' && NEW_RIGHT_METHODS.includes(method)) throw new SlackApiError('missing_scope', 'the Slack connection lacks a right');
  if (NOT_FOUND_ERRORS.includes(reason)) throw new SlackApiError('not_found', 'Slack has no such message');
  throw new SlackApiError('refused', 'Slack refused the request');
}

/** Null when the body is larger than Overdeck passes on. */
async function fileBytes(body: ReadableStream<Uint8Array> | null): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = body?.getReader();
  for (;;) {
    const part = (await reader?.read())?.value;
    if (part === undefined) return Buffer.concat(parts);
    size += part.byteLength;
    if (size > CHAT_FILE_LIMITS.fileBytes) {
      await reader?.cancel();
      return null;
    }
    parts.push(part);
  }
}

/** The bytes behind the address that `files.info` gave; null when there are too many. */
async function downloadFile(fetchFn: typeof fetch, accessToken: string, address: unknown, isPage: boolean): Promise<Buffer | null> {
  const url = typeof address === 'string' && URL.canParse(address) ? new URL(address) : null;
  if (url === null || url.protocol !== 'https:' || url.host !== SLACK_FILE_HOST) throw new SlackApiError('refused', 'Slack named no address of its own for the file');
  let status: number;
  let bytes: Buffer | null;
  try {
    ({ status, bytes } = await withRequestLimit('Slack file', SLACK_FILE_TIMEOUT_MS, (signal) =>
      outboundCall(url.href, { signal, lane: 'foreground' }, async () => {
        const res = await fetchFn(url.href, { headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'manual', signal });
        const isOther = !isPage && (res.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html');
        if (res.status === 200 && !isOther) return { status: 200, bytes: await fileBytes(res.body) };
        await res.body?.cancel();
        // A page in place of the file is as good as a refusal.
        return { status: isOther && res.status === 200 ? 403 : res.status, bytes: null };
      }),
    ));
  } catch (error) {
    throw new SlackApiError('unavailable', 'Slack did not deliver the file', { cause: error });
  }
  if (status === 200) return bytes;
  if (status === 401) throw new ProviderUnauthorizedError('Slack refused the integration access token');
  if (status === 429) throw new SlackApiError('rate_limited', 'Slack asked to slow down');
  if (status >= 500) throw new SlackApiError('unavailable', `Slack answered HTTP ${status}`);
  throw new SlackApiError('refused', 'Slack did not give the file');
}

/** Sends the bytes to the address that Slack gave for them. The address is the permission, so the token stays here. */
async function uploadFile(fetchFn: typeof fetch, address: unknown, bytes: Buffer): Promise<void> {
  const url = typeof address === 'string' && URL.canParse(address) ? new URL(address) : null;
  if (url === null || url.protocol !== 'https:' || url.host !== SLACK_FILE_HOST) throw new SlackApiError('refused', 'Slack named no address of its own for the file');
  let status: number;
  try {
    status = await withRequestLimit('Slack upload', SLACK_FILE_TIMEOUT_MS, (signal) =>
      outboundCall(url.href, { signal, write: true }, async () => {
        const res = await fetchFn(url.href, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bytes), redirect: 'manual', signal });
        await res.body?.cancel();
        return res.status;
      }),
    );
  } catch (error) {
    throw new SlackApiError('unavailable', 'Slack did not take the file', { cause: error });
  }
  if (status === 429) throw new SlackApiError('rate_limited', 'Slack asked to slow down');
  if (status >= 500) throw new SlackApiError('unavailable', `Slack answered HTTP ${status}`);
  if (status !== 200) throw new SlackApiError('refused', 'Slack did not take the file');
}

function actionsOf(buttons: readonly SlackButton[]): unknown {
  return {
    type: 'actions',
    elements: buttons.map((button, index) => ({
      type: 'button',
      action_id: `overdeck-${index}`,
      text: { type: 'plain_text', text: button.label.slice(0, SLACK_BUTTON_LABEL_MAX) },
      value: button.value,
      ...(button.style ? { style: button.style } : {}),
    })),
  };
}

function blocksOf(text: string, buttons: readonly SlackButton[]): unknown[] {
  return [{ type: 'section', text: { type: 'mrkdwn', text } }, actionsOf(buttons)];
}

/** The text and blocks of a direct message. Rich text is literal, so only `text` is escaped. */
function directBody({ headline, details, buttons }: SlackDirectMessage): Record<string, unknown> {
  const elements = [
    { type: 'rich_text_section', elements: [{ type: 'text', text: headline }] },
    // Slack may refuse an empty text element.
    ...(details === null || details === '' ? [] : [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: details }] }]),
  ];
  return {
    text: escapeText(headline),
    blocks: [{ type: 'rich_text', elements }, ...(buttons.length > 0 ? [actionsOf(buttons)] : [])],
  };
}

/** A value that an `ok` answer must carry. */
function expected(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new SlackApiError('unavailable', 'Slack left out a value of its answer');
  return value;
}

function threadMessage(value: unknown, appUserId: string): SlackThreadMessage[] {
  if (!isRecord(value) || typeof value['text'] !== 'string' || typeof value['ts'] !== 'string') return [];
  const user = typeof value['user'] === 'string' ? value['user'] : null;
  return [{ user, text: value['text'], ts: value['ts'], fromBot: typeof value['bot_id'] === 'string' || (user !== null && user === appUserId) }];
}

const threadField = (threadTs: string | null): { thread_ts?: string } => (threadTs === null ? {} : { thread_ts: threadTs });

export function createSlackWebApi(deps: SlackWebApiDeps): SlackWebApi {
  const fetchFn = deps.fetch ?? fetch;

  return {
    async post(teamId, message) {
      const json: Record<string, unknown> = {
        channel: message.channel,
        ...threadField(message.threadTs),
        unfurl_links: false,
        unfurl_media: false,
      };
      if ('markdown' in message) {
        json['markdown_text'] = keepLineBreaks(message.markdown, SLACK_ANSWER_MAX_CHARS);
      } else {
        const text = escapeText(message.text);
        json['text'] = text;
        if (message.buttons !== undefined && message.buttons.length > 0) json['blocks'] = blocksOf(text, message.buttons);
      }
      await deps.tokens.withToken('slack', teamId, (token) => callSlack(fetchFn, token.accessToken, 'chat.postMessage', { write: true, json }));
    },

    async postFiles(teamId, { channel, threadTs }, files, signal, comment) {
      const uploaded: { readonly id: string; readonly title: string }[] = [];
      for (const { name, bytes } of files) {
        const form = { filename: name, length: String(bytes.length) };
        const place = await unlessAborted(deps.tokens.withToken('slack', teamId, (token) => callSlack(fetchFn, token.accessToken, 'files.getUploadURLExternal', { write: false, form })), signal);
        const id = expected(place['file_id']);
        await unlessAborted(uploadFile(fetchFn, place['upload_url'], bytes), signal);
        uploaded.push({ id, title: name });
      }
      signal.throwIfAborted();
      // From here on the signal stops nothing: only Slack can say whether the files stand in the channel.
      const json = { files: uploaded, channel_id: channel, ...threadField(threadTs), ...(comment === undefined ? {} : { initial_comment: escapeText(comment) }) };
      await deps.tokens.withToken('slack', teamId, async ({ accessToken }) => {
        await callSlack(fetchFn, accessToken, 'files.completeUploadExternal', { write: true, json }).catch((error: unknown) => {
          throw error instanceof SlackApiError && error.code === 'unavailable' ? new SlackApiError('unconfirmed', 'Slack did not confirm the files', { cause: error }) : error;
        });
      });
    },

    postLine(teamId, { channel, threadTs, text }) {
      const json = { channel, thread_ts: threadTs, unfurl_links: false, unfurl_media: false, text: escapeText(text) };
      return deps.tokens.withToken('slack', teamId, async (token) => {
        const { ts } = await callSlack(fetchFn, token.accessToken, 'chat.postMessage', { write: true, json });
        return typeof ts === 'string' && ts !== '' ? ts : null;
      });
    },

    async updateLine(teamId, { channel, ts }, text) {
      const json = { channel, ts, text: escapeText(text), blocks: [] };
      await deps.tokens.withToken('slack', teamId, (token) => callSlack(fetchFn, token.accessToken, 'chat.update', { write: true, json }));
    },

    async react(teamId, { channel, ts, name }) {
      const json = { channel, timestamp: ts, name };
      await deps.tokens.withToken('slack', teamId, (token) => callSlack(fetchFn, token.accessToken, 'reactions.add', { write: true, json }));
    },

    async postEphemeral(teamId, message) {
      const { channel, threadTs, user, text } = message;
      const json = { channel, ...threadField(threadTs), user, text: escapeText(text) };
      await deps.tokens.withToken('slack', teamId, (token) => callSlack(fetchFn, token.accessToken, 'chat.postEphemeral', { write: true, json }));
    },

    readThread(teamId, thread) {
      const form = { channel: thread.channel, ts: thread.threadTs, latest: thread.before, limit: String(SLACK_THREAD_LIMIT) };
      return deps.tokens.withToken('slack', teamId, async (token) => {
        const body = await callSlack(fetchFn, token.accessToken, 'conversations.replies', { write: false, form });
        const messages = Array.isArray(body['messages']) ? body['messages'] : [];
        return { messages: messages.flatMap((value: unknown) => threadMessage(value, token.appUserId)), more: body['has_more'] === true };
      });
    },

    hasPosted(teamId, { channel, threadTs, words, sinceMs }) {
      return deps.tokens.withToken('slack', teamId, async (token) => {
        let cursor = '';
        for (let page = 0; page < SLACK_LIST_MAX_PAGES; page += 1) {
          const form = { channel, ts: threadTs, oldest: String(sinceMs / 1_000), limit: String(SLACK_THREAD_LIMIT), ...(cursor === '' ? {} : { cursor }) };
          const body = await callSlack(fetchFn, token.accessToken, 'conversations.replies', { write: false, form });
          if (!Array.isArray(body['messages'])) throw new SlackApiError('unavailable', 'Slack answered a malformed thread');
          if (body['messages'].flatMap((value: unknown) => threadMessage(value, token.appUserId)).some(({ fromBot, text }) => fromBot && text.includes(words))) return true;
          const metadata = body['response_metadata'];
          const next = isRecord(metadata) ? metadata['next_cursor'] : undefined;
          if (typeof next !== 'string' || next === '') return false;
          cursor = next;
        }
        throw new SlackApiError('unavailable', 'the thread has too many messages to look through');
      });
    },

    readMessage(teamId, { channel, threadTs, ts }) {
      const form = { channel, ts: threadTs, oldest: ts, latest: ts, inclusive: 'true', limit: String(SLACK_THREAD_LIMIT) };
      return deps.tokens.withToken('slack', teamId, async (token) => {
        let body: Record<string, unknown>;
        try {
          body = await callSlack(fetchFn, token.accessToken, 'conversations.replies', { write: false, form });
        } catch (error) {
          if (error instanceof SlackApiError && error.code === 'not_found') return null;
          throw error;
        }
        if (!Array.isArray(body['messages'])) throw new SlackApiError('unavailable', 'Slack answered a malformed thread');
        // The first message of a thread comes along, whatever the time range says.
        const found: unknown = body['messages'].find((value: unknown) => isRecord(value) && value['ts'] === ts);
        // Slack keeps the first message of a thread that has replies, as a tombstone.
        if (!isRecord(found) || found['subtype'] === 'tombstone') return null;
        return typeof found['text'] === 'string' ? found['text'] : '';
      });
    },

    channelName(teamId, channel) {
      return deps.tokens.withToken('slack', teamId, async (token) => {
        const { channel: info } = await callSlack(fetchFn, token.accessToken, 'conversations.info', { write: false, form: { channel } });
        return (isRecord(info) && memberText(info['name'])) || null;
      });
    },

    file(teamId, id) {
      return deps.tokens.withToken('slack', teamId, async ({ accessToken }): Promise<SlackFile> => {
        const { file } = await callSlack(fetchFn, accessToken, 'files.info', { write: false, form: { file: id } });
        if (!isRecord(file)) throw new SlackApiError('unavailable', 'Slack left out a value of its answer');
        const { name, mimetype: type, size } = file;
        if (file['mode'] === 'external' || file['is_external'] === true) return { why: 'external' };
        if (typeof size === 'number' && size > CHAT_FILE_LIMITS.fileBytes) return { why: 'too_big' };
        const isPage = type === 'text/html' || (typeof name === 'string' && /\.html?$/i.test(name));
        const bytes = await downloadFile(fetchFn, accessToken, file['url_private_download'] ?? file['url_private'], isPage);
        if (bytes === null) return { why: 'too_big' };
        return { bytes, ...(typeof name === 'string' ? { name } : {}), ...(typeof type === 'string' ? { type } : {}) };
      });
    },

    openDirect(teamId, user) {
      return deps.tokens.withToken('slack', teamId, async (token) => {
        const { channel } = await callSlack(fetchFn, token.accessToken, 'conversations.open', { write: true, json: { users: user } });
        return expected(isRecord(channel) ? channel['id'] : undefined);
      });
    },

    postDirect(teamId, channel, message) {
      const json = { channel, ...directBody(message), unfurl_links: false, unfurl_media: false };
      return deps.tokens.withToken('slack', teamId, async (token) =>
        expected((await callSlack(fetchFn, token.accessToken, 'chat.postMessage', { write: true, json }))['ts']),
      );
    },

    async updateDirect(teamId, { channel, ts }, message) {
      const json = { channel, ts, ...directBody(message) };
      await deps.tokens.withToken('slack', teamId, (token) => callSlack(fetchFn, token.accessToken, 'chat.update', { write: true, json }));
    },
  };
}

/** At the start of the dashboard files are loaded before overdeck.ai, which hands out the token, is connected. */
const FILE_WAIT_SECONDS = 30;

/** One file of a message, as `ChatFiles` takes it. */
export async function loadSlackFile(api: Pick<SlackWebApi, 'file'>, teamId: string, { ref }: ChatFileRef): ReturnType<ChatFileLoader> {
  if (ref === null) return { why: 'not_loaded' };
  try {
    return await api.file(teamId, ref);
  } catch (error) {
    if (error instanceof SlackApiError && error.code === 'missing_scope') return { why: 'no_right' };
    if (isSlackTransient(error)) throw new ChatFileTryLater(error instanceof SlackApiError && error.code === 'unavailable' ? null : FILE_WAIT_SECONDS);
    return { why: 'not_loaded' };
  }
}

/** What Slack advises for one page of a cursor list. */
export const SLACK_LIST_PAGE_SIZE = 200;
export const SLACK_LIST_MAX_PAGES = 10;
/** Slackbot is a person to Slack: its `is_bot` is false. */
const SLACKBOT_ID = 'USLACKBOT';

/** Every entry of a cursor list, one `withToken` call per page; `truncated` when a cursor is left (PAN-6603 D-9). */
async function listPages(
  deps: SlackWebApiDeps,
  teamId: string,
  method: string,
  form: Record<string, string>,
  key: string,
): Promise<{ readonly entries: readonly unknown[]; readonly truncated: boolean }> {
  const fetchFn = deps.fetch ?? fetch;
  const entries: unknown[] = [];
  let cursor = '';
  for (let page = 0; page < SLACK_LIST_MAX_PAGES; page += 1) {
    const pageForm = { ...form, limit: String(SLACK_LIST_PAGE_SIZE), ...(cursor === '' ? {} : { cursor }) };
    const body = await deps.tokens.withToken('slack', teamId, (token) => callSlack(fetchFn, token.accessToken, method, { write: false, form: pageForm }));
    const listed = body[key];
    if (!Array.isArray(listed)) throw new SlackApiError('unavailable', 'Slack answered a malformed list');
    entries.push(...(listed as unknown[]));
    const metadata = body['response_metadata'];
    const next = isRecord(metadata) ? metadata['next_cursor'] : undefined;
    cursor = typeof next === 'string' ? next : '';
    if (cursor === '') return { entries, truncated: false };
  }
  return { entries, truncated: true };
}

/** D-7, D-8: null for a bot, a deactivated account, or an id or name the allowlist would refuse. */
function slackMember(value: unknown): LinearMember | null {
  if (!isRecord(value) || value['deleted'] === true || value['is_bot'] === true) return null;
  const id = value['id'];
  if (typeof id !== 'string' || id === SLACKBOT_ID || !INTEGRATION_USER_ID_RE.test(id)) return null;
  const profile = value['profile'];
  const displayName = memberText(value['real_name']) || memberText(value['name']);
  const name = memberText(isRecord(profile) ? profile['display_name'] : undefined) || displayName;
  return name === '' ? null : { id, name, displayName: displayName || name };
}

/** The people of a Slack workspace, by name, in the shape of `listLinearMembers` (PAN-6603 FR-3). */
export async function listSlackMembers(
  deps: SlackWebApiDeps,
  teamId: string,
): Promise<{ readonly members: readonly LinearMember[]; readonly truncated: boolean }> {
  const { entries, truncated } = await listPages(deps, teamId, 'users.list', {}, 'members');
  const members = entries.map(slackMember).filter((member) => member !== null);
  members.sort((a, b) => a.name.localeCompare(b.name));
  return { members, truncated };
}

/** Who a user id is in this workspace: Overdeck's own app, another app of it, or anybody else (PAN-8194). */
export async function slackUserKind(deps: SlackWebApiDeps, teamId: string, user: string): Promise<'overdeck' | 'app' | 'other'> {
  return deps.tokens.withToken('slack', teamId, async (token) => {
    if (token.appUserId === user) return 'overdeck';
    const { user: info } = await callSlack(deps.fetch ?? fetch, token.accessToken, 'users.info', { write: false, form: { user } });
    return isRecord(info) && info['is_bot'] === true && info['deleted'] !== true && info['team_id'] === teamId ? 'app' : 'other';
  });
}

/** The people of one channel: the ids that Slack names for it, with what `listSlackMembers` says of them (PAN-7895). */
export async function listSlackChannelMembers(
  deps: SlackWebApiDeps,
  teamId: string,
  channel: string,
): Promise<{ readonly members: readonly LinearMember[]; readonly truncated: boolean }> {
  const inChannel = await listPages(deps, teamId, 'conversations.members', { channel }, 'members');
  const ids = new Set(inChannel.entries);
  const people = await listSlackMembers(deps, teamId);
  return { members: people.members.filter(({ id }) => ids.has(id)), truncated: inChannel.truncated || people.truncated };
}

/** Everybody in one channel, by id only, also people from other workspaces and bots. `truncated` above 2,000 (PAN-8410). */
export async function listSlackChannelMemberIds(
  deps: SlackWebApiDeps,
  teamId: string,
  channel: string,
): Promise<{ readonly ids: readonly string[]; readonly truncated: boolean }> {
  const { entries, truncated } = await listPages(deps, teamId, 'conversations.members', { channel }, 'members');
  const ids = entries.filter((id) => typeof id === 'string');
  // Overdeck itself is in the channel, so an empty list is no answer either.
  if (ids.length === 0 || ids.length !== entries.length) throw new SlackApiError('unavailable', 'Slack answered a malformed list');
  return { ids, truncated };
}

/** A stranger of a shared channel, a guest, or somebody of another workspace (PAN-8410). */
export async function isOutsideSlackWorkspace(deps: SlackWebApiDeps, teamId: string, user: string): Promise<boolean> {
  const { user: info } = await deps.tokens.withToken('slack', teamId, (token) => callSlack(deps.fetch ?? fetch, token.accessToken, 'users.info', { write: false, form: { user } }));
  if (!isRecord(info)) throw new SlackApiError('unavailable', 'Slack left out the user');
  return info['is_stranger'] === true || info['is_restricted'] === true || info['is_ultra_restricted'] === true || info['team_id'] !== teamId;
}

export interface SlackChannel {
  readonly id: string;
  readonly name: string;
  readonly isPrivate: boolean;
}

/** Null for an entry whose id the config would refuse, or that has no name. */
function slackChannel(value: unknown): SlackChannel | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  const name = memberText(value['name']);
  if (typeof id !== 'string' || !SLACK_CHANNEL_ID_RE.test(id) || name === '') return null;
  return { id, name, isPrivate: value['is_private'] === true };
}

/**
 * The channels the bot is in, by name (PAN-6603 FR-4). Direct messages are left out: the app has no
 * `im:read` or `mpim:read` scope, and naming their types can fail the whole call (D-6).
 */
export async function listSlackChannels(
  deps: SlackWebApiDeps,
  teamId: string,
): Promise<{ readonly channels: readonly SlackChannel[]; readonly truncated: boolean }> {
  const form = { types: 'public_channel,private_channel', exclude_archived: 'true' };
  const { entries, truncated } = await listPages(deps, teamId, 'users.conversations', form, 'channels');
  const channels = entries.map(slackChannel).filter((channel) => channel !== null);
  channels.sort((a, b) => a.name.localeCompare(b.name));
  return { channels, truncated };
}
