/**
 * Slack Web API client for the integration intake (PRD PAN-6141 WI-4). Web APIs only.
 *
 * Every call goes through the injected `fetch` with a 5 s timeout: an AbortController whose timer is
 * created with `setTimeout` (so fake timers drive it in tests) and cleared in `finally`.
 *
 * Failure kinds the callers act on:
 * - `SlackUnavailable`: a network error, a timeout, a non-200 status or a body that is not JSON.
 *   Nothing about the install changes.
 * - `SlackApiError`: Slack answered `ok: false`. `code` is Slack's `error`, kept only when it looks
 *   like one (`^[a-z_]{1,64}$`), else `unknown`. `isDeadToken(code)` says whether the bot token is gone.
 *
 * `oauth.v2.access` and `apps.uninstall` are form-encoded POSTs with the client id and secret in the
 * body. `chat.*` are JSON POSTs with `Authorization: Bearer`. `users.info` and `auth.test` are
 * form-encoded POSTs with the bearer header. No error message carries a token, a code or a body.
 */
import type { SlackConfig } from '../env.ts';

export const SLACK_AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize';
export const SLACK_API_BASE = 'https://slack.com/api/';
/**
 * D-13: a workspace gets a scope that is added later only when Slack is installed in it again. `files:read` came
 * with PAN-7891: until then the machine passes on the text and says in the thread what to press. `files:write` came with PAN-8250: until then an answer goes without its files.
 */
export const SLACK_BOT_SCOPES = [
  'app_mentions:read',
  'channels:history',
  'groups:history',
  'im:history',
  'mpim:history',
  'chat:write',
  'im:write',
  'users:read',
  'channels:read',
  'groups:read',
  'files:read',
  'files:write',
  'reactions:write',
] as const;
export const SLACK_BOT_EVENTS = ['app_mention', 'message.im', 'message.channels', 'message.groups', 'message.mpim', 'app_uninstalled', 'tokens_revoked'] as const;
/** Every Slack request is aborted after this long. */
export const SLACK_TIMEOUT_MS = 5_000;
/** The four routes; routes.ts and the manifest test both use these. */
export const SLACK_PATHS = {
  install: '/i/slack/install',
  callback: '/i/slack/callback',
  events: '/i/slack/events',
  interactivity: '/i/slack/interactivity',
} as const;

/** Slack's `oauth/v2/authorize` URL with the bot scopes. */
export function slackAuthorizeUrl(config: SlackConfig, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    scope: SLACK_BOT_SCOPES.join(','),
    redirect_uri: redirectUri,
    state,
  });
  return `${SLACK_AUTHORIZE_URL}?${params.toString()}`;
}

export interface SlackApiContext {
  readonly fetch: typeof fetch;
  readonly config: SlackConfig;
}

/** Network error, timeout, non-200 status or a body that is not JSON. */
export class SlackUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SlackUnavailable';
  }
}

const SLACK_ERROR_RE = /^[a-z_]{1,64}$/;

/** Slack answered `ok: false`; `code` is its `error`, kept only when it matches ^[a-z_]{1,64}$, else 'unknown'. */
export class SlackApiError extends Error {
  readonly code: string;
  constructor(code: unknown) {
    const kept = typeof code === 'string' && SLACK_ERROR_RE.test(code) ? code : 'unknown';
    super(`Slack answered ok: false (${kept})`);
    this.name = 'SlackApiError';
    this.code = kept;
  }
}

const DEAD_TOKEN_CODES: readonly string[] = ['invalid_auth', 'account_inactive', 'token_revoked', 'token_expired', 'not_authed'];

/** The bot token no longer works. */
export function isDeadToken(code: string): boolean {
  return DEAD_TOKEN_CODES.includes(code);
}

export type SlackGrant =
  | {
    readonly kind: 'workspace';
    readonly accessToken: string;
    readonly botUserId: string;
    readonly teamId: string;
    readonly teamName: string;
    readonly installerId: string;
  }
  | { readonly kind: 'organization' };

/**
 * `oauth.v2.access`. An organization-wide grant (`team: null` or `is_enterprise_install: true`)
 * answers `organization` (D-16). A grant without a token, bot user, team id or installer is
 * `SlackUnavailable`; `ok: false` is `SlackApiError`.
 */
export async function exchangeSlackCode(ctx: SlackApiContext, code: string, redirectUri: string): Promise<SlackGrant> {
  const body = await call(ctx, 'oauth.v2.access', formInit({
    code,
    redirect_uri: redirectUri,
    client_id: ctx.config.clientId,
    client_secret: ctx.config.clientSecret,
  }));
  const team = body['team'];
  if (team === null || body['is_enterprise_install'] === true) return { kind: 'organization' };
  const authedUser = body['authed_user'];
  const accessToken = body['access_token'];
  const botUserId = body['bot_user_id'];
  const teamId = isRecord(team) ? team['id'] : undefined;
  const teamName = isRecord(team) ? team['name'] : undefined;
  const installerId = isRecord(authedUser) ? authedUser['id'] : undefined;
  if (!nonEmpty(accessToken) || !nonEmpty(botUserId) || !nonEmpty(teamId) || !nonEmpty(installerId)) {
    throw new SlackUnavailable('Slack answered an incomplete grant');
  }
  return { kind: 'workspace', accessToken, botUserId, teamId, teamName: typeof teamName === 'string' ? teamName : '', installerId };
}

/** The person's display name, or null on any failure. Never throws. */
export async function slackUserName(ctx: SlackApiContext, token: string, userId: string): Promise<string | null> {
  try {
    const body = await call(ctx, 'users.info', formInit({ user: userId }, token));
    const user = body['user'];
    if (!isRecord(user)) return null;
    const profile = user['profile'];
    const candidates = [isRecord(profile) ? profile['display_name'] : undefined, user['real_name'], user['name']];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export async function postSlackMessage(
  ctx: SlackApiContext,
  token: string,
  input: { readonly channel: string; readonly threadTs: string | null; readonly text: string },
): Promise<void> {
  await call(ctx, 'chat.postMessage', jsonInit({ channel: input.channel, ...threadOf(input.threadTs), text: input.text, unfurl_links: false, unfurl_media: false }, token));
}

/** Shown only to `user`. In a thread it shows only when that thread is already active (D-15). */
export async function postSlackEphemeral(
  ctx: SlackApiContext,
  token: string,
  input: { readonly channel: string; readonly user: string; readonly threadTs: string | null; readonly text: string },
): Promise<void> {
  await call(ctx, 'chat.postEphemeral', jsonInit({
    channel: input.channel,
    user: input.user,
    ...threadOf(input.threadTs),
    text: input.text,
    unfurl_links: false,
    unfurl_media: false,
  }, token));
}

/** `auth.test`: true when the token works, false when Slack calls it dead; throws SlackUnavailable otherwise. */
export async function slackTokenAlive(ctx: SlackApiContext, token: string): Promise<boolean> {
  try {
    await call(ctx, 'auth.test', formInit({}, token));
    return true;
  } catch (err) {
    if (err instanceof SlackApiError) {
      if (isDeadToken(err.code)) return false;
      throw new SlackUnavailable(`Slack auth.test answered ${err.code}`);
    }
    throw err;
  }
}

/** `apps.uninstall` (D-12), best effort. Never throws. */
export async function uninstallSlackApp(ctx: SlackApiContext, token: string): Promise<void> {
  try {
    await call(ctx, 'apps.uninstall', formInit({ client_id: ctx.config.clientId, client_secret: ctx.config.clientSecret }, token));
  } catch {
    // The install is deleted on Overdeck's side either way.
  }
}

/** & < > as Slack entities, so a machine label cannot form a mention or a link. */
export function escapeSlack(text: string): string {
  return text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] as string);
}

function threadOf(threadTs: string | null): { thread_ts?: string } {
  return threadTs === null ? {} : { thread_ts: threadTs };
}

function formInit(fields: Record<string, string>, token?: string): RequestInit {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (token !== undefined) headers['Authorization'] = `Bearer ${token}`;
  return { method: 'POST', headers, body: new URLSearchParams(fields).toString() };
}

function jsonInit(body: Record<string, unknown>, token: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  };
}

/** One Web API call with the 5 s timeout; answers the `ok: true` body. */
async function call(ctx: SlackApiContext, method: string, init: RequestInit): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Slack request timed out')), SLACK_TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await ctx.fetch(SLACK_API_BASE + method, { ...init, signal: controller.signal });
    status = res.status;
    // Read the body inside the timeout too, so a stalled body cannot hang the caller.
    text = await res.text();
  } catch (err) {
    throw new SlackUnavailable(controller.signal.aborted ? 'Slack request timed out' : 'Slack request failed', { cause: err });
  } finally {
    clearTimeout(timer);
  }
  if (status !== 200) throw new SlackUnavailable(`Slack ${method} answered HTTP ${status}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new SlackUnavailable(`Slack ${method} answered a body that is not JSON`);
  }
  if (!isRecord(body)) throw new SlackUnavailable(`Slack ${method} answered a malformed body`);
  if (body['ok'] !== true) throw new SlackApiError(body['error']);
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}
