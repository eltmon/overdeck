/**
 * The Slack app's routes on the connect Worker (PRD PAN-6141 WI-8 to WI-10).
 *
 * Install (FR-6): `/i/slack/install` → Slack's `oauth/v2/authorize` with the ten bot scopes →
 * `/i/slack/callback` (exchange, install). One single-use 15-minute state binds the two steps:
 * `<doId>.<nonce>`, the account Durable Object's id and 32 hex of nonce; only the nonce's SHA-256
 * leaves this module, and every state call names `provider: 'slack'`, so a Linear link cannot finish
 * here. The callback consumes the state **before** it exchanges the code, so a spent link never mints
 * a token, and it never revokes a token: Slack may hand back the same bot token for a workspace that
 * approves the app again (D-11). An organization-wide grant is refused (D-16).
 *
 * Webhooks (FR-5): `POST /i/slack/events` and `POST /i/slack/interactivity` read at most 256 KiB,
 * check Slack's `v0` HMAC over the **raw bytes** and the 300-second timestamp window before they parse
 * anything, then drop what is not work for Overdeck (`readSlackEvent` null) with no Durable Object
 * call and no limiter (D-17). The rest is rate-limited per team (`slack:<team>`, or
 * `slack-thread:<team>` for plain thread replies) and sent to the workspace's install DO, which
 * answers before any Slack call (NFR-3). A failed forward answers 500 so Slack retries.
 *
 * Pages are plain HTML with every interpolated value escaped and `default-src 'none'`. No response
 * body or log line carries a code, a nonce, a signature, a token or a body field (NFR-2).
 */
import { INTEGRATION_BODY_MAX_BYTES } from '../../../../packages/contracts/src/connect.ts';
import type { IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import type { SlackInbound } from '../../../../packages/contracts/src/factory-bridge.ts';
import { readSlackEvent } from '../../../../packages/contracts/src/factory-bridge.ts';
import type { SlackConfig } from '../env.ts';
import { HDR_PROVIDER, INSTALL_PATHS, INTERNAL, parseSlackConfig } from '../env.ts';
import { json } from '../http.ts';
import { bytesToHex } from '../fingerprint.ts';
import { sha256Hex, timingSafeEqualHex } from '../inbox.ts';
import { readCapped } from '../inbox-intake.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import { cleanName, htmlPage } from './linear-routes.ts';
import type { SlackApiContext, SlackGrant } from './slack-api.ts';
import { exchangeSlackCode, SLACK_AUTHORIZE_URL, SLACK_BOT_SCOPES, SLACK_PATHS, SlackApiError, slackUserName } from './slack-api.ts';

const STATE_RE = /^([0-9a-f]{64})\.([0-9a-f]{32})$/;
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
/** Slack refuses requests whose timestamp is further than this from now (verifying-requests). */
export const SLACK_MAX_SKEW_SECONDS = 300;
const SIGNATURE_RE = /^v0=([0-9a-f]{64})$/;
const TIMESTAMP_RE = /^\d{1,12}$/;

export const SLACK_PAGE_TEXT = {
  expired: 'This install link has expired. Start again from Overdeck Settings → Anywhere → Integrations.',
  cancelled: 'Install cancelled. Nothing was stored.',
  organization: 'Install Overdeck into one workspace, not the whole organization.',
  installed: (workspace: string) => `Overdeck is installed in ${workspace}. Mention @Overdeck in a channel, or send it a direct message, to start.`,
  unavailable: 'Slack did not answer. Start again in a minute from Overdeck Settings → Anywhere → Integrations.',
} as const;

const expiredPage = (): Response => htmlPage(400, 'Install link expired', SLACK_PAGE_TEXT.expired);
const cancelledPage = (): Response => htmlPage(200, 'Install cancelled', SLACK_PAGE_TEXT.cancelled);
const unavailablePage = (): Response => htmlPage(502, 'Slack did not answer', SLACK_PAGE_TEXT.unavailable);

export interface InstallState {
  /** The state exactly as the provider echoes it back. */
  readonly raw: string;
  readonly accountDoId: string;
  readonly nonceHash: string;
  readonly stub: DurableObjectStub;
}

/** Reads `<doId>.<nonce>`; null when it is malformed. Jira's routes use it too. */
export async function stateOf(rc: RequestContext, url: URL): Promise<InstallState | null> {
  const raw = url.searchParams.get('state') ?? '';
  const match = STATE_RE.exec(raw);
  if (!match) return null;
  const [, accountDoId, nonce] = match as unknown as [string, string, string];
  let stub: DurableObjectStub;
  try {
    stub = rc.env.DIRECTORY.get(rc.env.DIRECTORY.idFromString(accountDoId));
  } catch {
    return null;
  }
  return { raw, accountDoId, nonceHash: await sha256Hex(nonce), stub };
}

/** One account DO state op for a Slack state. */
async function stateOp(state: InstallState, body: Record<string, unknown>): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const res = await state.stub.fetch('https://directory' + INTERNAL.integrationState, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, provider: 'slack', nonceHash: state.nonceHash }),
  });
  let answer: Record<string, unknown> = {};
  try {
    const value: unknown = await res.json();
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) answer = value as Record<string, unknown>;
  } catch {
    // Mapped by status.
  }
  return { ok: res.status === 200, body: answer };
}

export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

/** The shared front of both steps: configuration, then the state. */
async function begin(req: Request, rc: RequestContext): Promise<
  { done: Response } | { done: null; config: SlackConfig; api: SlackApiContext; url: URL; state: InstallState }
> {
  const config = parseSlackConfig(rc.env);
  if (config === null) return { done: json({ error: 'slack_not_configured' }, 503) };
  const url = new URL(req.url);
  const state = await stateOf(rc, url);
  if (state === null) return { done: expiredPage() };
  return { done: null, config, api: { fetch: rc.deps.fetch, config }, url, state };
}

/** GET /i/slack/install?state=…: send the person to Slack's consent screen. */
export const slackInstall: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const { config, state } = front;
  if (!(await stateOp(state, { op: 'peek', stage: 'new' })).ok) {
    logFrame('slack-install', null, 'expired');
    return expiredPage();
  }
  const params = new URLSearchParams({
    client_id: config.clientId,
    scope: SLACK_BOT_SCOPES.join(','),
    redirect_uri: `${rc.config.publicBaseUrl}${SLACK_PATHS.callback}`,
    state: state.raw,
  });
  logFrame('slack-install', null, 'redirected');
  return redirect(`${SLACK_AUTHORIZE_URL}?${params.toString()}`);
};

/** GET /i/slack/callback?code=…&state=…: spend the state, exchange the code, install. */
export const slackCallback: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const { api, url, state } = front;
  if (url.searchParams.has('error')) {
    await stateOp(state, { op: 'consume' });
    logFrame('slack-callback', null, 'cancelled');
    return cancelledPage();
  }
  const code = url.searchParams.get('code');
  // D-11: single use, spent before the exchange, so a spent or foreign link never mints a token.
  const consumed = code ? await stateOp(state, { op: 'consume' }) : null;
  const environmentId = consumed?.body['environmentId'];
  if (!code || consumed === null || !consumed.ok || typeof environmentId !== 'string') {
    logFrame('slack-callback', null, 'expired');
    return expiredPage();
  }
  let grant: SlackGrant;
  try {
    grant = await exchangeSlackCode(api, code, `${rc.config.publicBaseUrl}${SLACK_PATHS.callback}`);
  } catch (err) {
    logFrame('slack-callback', environmentId, err instanceof SlackApiError ? 'code_refused' : 'unavailable');
    return err instanceof SlackApiError ? expiredPage() : unavailablePage();
  }
  if (grant.kind === 'organization') {
    logFrame('slack-callback', environmentId, 'organization');
    return htmlPage(400, 'Install into one workspace', SLACK_PAGE_TEXT.organization);
  }
  if (!ID_RE.test(grant.teamId) || !ID_RE.test(grant.botUserId) || !ID_RE.test(grant.installerId)) {
    logFrame('slack-callback', environmentId, 'bad_identity');
    return unavailablePage();
  }
  const installer: IntegrationUser = { id: grant.installerId, name: cleanName((await slackUserName(api, grant.accessToken, grant.installerId)) ?? '', 'Slack user') };
  const workspaceName = cleanName(grant.teamName, 'Slack workspace');
  const installStub = rc.env.INSTALLS.get(rc.env.INSTALLS.idFromName(`slack:${grant.teamId}`));
  const res = await installStub.fetch('https://install' + INSTALL_PATHS.install, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [HDR_PROVIDER]: 'slack' },
    body: JSON.stringify({
      accountDoId: state.accountDoId,
      environmentId,
      workspaceId: grant.teamId,
      workspaceName,
      appUserId: grant.botUserId,
      installer,
      accessToken: grant.accessToken,
    }),
  });
  await res.body?.cancel();
  if (res.status !== 200) {
    // D-11: no revoke. The token may be the one a working install already holds.
    logFrame('slack-callback', environmentId, `install_failed_${res.status}`);
    return unavailablePage();
  }
  logFrame('slack-callback', environmentId, 'installed');
  return htmlPage(200, 'Overdeck installed', SLACK_PAGE_TEXT.installed(workspaceName));
};

/**
 * Slack's request check (FR-5): `X-Slack-Signature` is `v0=` plus the hex HMAC-SHA256 of
 * `v0:<X-Slack-Request-Timestamp>:<raw body>` with the signing secret, and the timestamp is at most
 * 300 seconds from now. The base string is built from the raw bytes, never from a parsed body.
 */
export async function verifySlack(req: Request, raw: Uint8Array, signingSecret: string, nowMs: number): Promise<'ok' | 'bad_signature' | 'stale'> {
  const timestamp = req.headers.get('X-Slack-Request-Timestamp') ?? '';
  const match = SIGNATURE_RE.exec(req.headers.get('X-Slack-Signature') ?? '');
  if (!TIMESTAMP_RE.test(timestamp) || match === null) return 'bad_signature';
  const prefix = new TextEncoder().encode(`v0:${timestamp}:`);
  const base = new Uint8Array(prefix.byteLength + raw.byteLength);
  base.set(prefix, 0);
  base.set(raw, prefix.byteLength);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, base)));
  if (!timingSafeEqualHex(match[1]!, expected)) return 'bad_signature';
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SLACK_MAX_SKEW_SECONDS) return 'stale';
  return 'ok';
}

/** The shared front of both webhooks: configuration, the capped raw read and the signature. */
async function verified(req: Request, rc: RequestContext, frame: string): Promise<{ done: Response } | { done: null; raw: Uint8Array }> {
  const config = parseSlackConfig(rc.env);
  if (config === null) return { done: json({ error: 'slack_not_configured' }, 503) };
  const read = await readCapped(req, INTEGRATION_BODY_MAX_BYTES);
  if (!read.ok) {
    logFrame(frame, null, 'too_large');
    return { done: json({ error: 'too_large' }, 413) };
  }
  const check = await verifySlack(req, read.body, config.signingSecret, rc.deps.now());
  if (check !== 'ok') {
    logFrame(frame, null, check);
    return { done: json({ error: check }, 401) };
  }
  return { done: null, raw: read.body };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** D-17: a per-team limit, with plain thread replies counted apart so a chatty thread cannot block new work. */
async function limited(rc: RequestContext, event: SlackInbound): Promise<boolean> {
  if (!rc.env.INTEGRATION_LIMIT) return false;
  const key = event.source === 'thread' ? `slack-thread:${event.teamId}` : `slack:${event.teamId}`;
  const { success } = await rc.env.INTEGRATION_LIMIT.limit({ key });
  return !success;
}

/** POSTs one install DO path of `slack:<team>`; null when the call threw. */
async function callInstall(rc: RequestContext, teamId: string, path: string, body: unknown): Promise<Response | null> {
  try {
    return await rc.env.INSTALLS.get(rc.env.INSTALLS.idFromName(`slack:${teamId}`)).fetch('https://install' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [HDR_PROVIDER]: 'slack' },
      body: JSON.stringify(body),
    });
  } catch {
    return null;
  }
}

/** The install DO's outcome code for the log; never a body field. */
async function outcomeOf(res: Response): Promise<string> {
  try {
    const answer: unknown = await res.json();
    const value = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>)['outcome'] : undefined;
    if (typeof value === 'string' && /^[a-z_]{1,32}$/.test(value)) return value;
  } catch {
    // Logged by status.
  }
  return `status_${res.status}`;
}

/** Sends a verified event to the install DO; a throw or a 5xx answers 500 so Slack retries. */
async function forward(rc: RequestContext, frame: string, event: SlackInbound, text: string): Promise<Response | null> {
  if (await limited(rc, event)) {
    logFrame(frame, null, 'rate_limited');
    return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }
  const res = await callInstall(rc, event.teamId, INSTALL_PATHS.event, { body: text });
  if (res === null) {
    logFrame(frame, null, 'install_unreachable');
    return json({ error: 'internal_error' }, 500);
  }
  logFrame(frame, null, await outcomeOf(res));
  return res.status >= 500 ? json({ error: 'internal_error' }, 500) : null;
}

/** A signed removal: `app_uninstalled`, or `tokens_revoked` that names a bot token (D-10). */
function removalOf(payload: Record<string, unknown>): { teamId: string; eventTimeMs: number } | null {
  const event = payload['event'];
  if (payload['type'] !== 'event_callback' || typeof event !== 'object' || event === null) return null;
  const record = event as Record<string, unknown>;
  const tokens = record['tokens'];
  const bot = typeof tokens === 'object' && tokens !== null ? (tokens as Record<string, unknown>)['bot'] : undefined;
  const removal = record['type'] === 'app_uninstalled' || (record['type'] === 'tokens_revoked' && Array.isArray(bot) && bot.length > 0);
  const teamId = payload['team_id'];
  const eventTime = payload['event_time'];
  if (!removal || typeof teamId !== 'string' || !ID_RE.test(teamId)) return null;
  if (typeof eventTime !== 'number' || !Number.isSafeInteger(eventTime) || eventTime < 0) return null;
  return { teamId, eventTimeMs: eventTime * 1000 };
}

/** POST /i/slack/events: every workspace's Events API deliveries for the Overdeck app. */
export const slackEvents: Handler = async (req, rc) => {
  const front = await verified(req, rc, 'slack-events');
  if (front.done) return front.done;
  const text = new TextDecoder().decode(front.raw);
  const payload = parseObject(text);
  if (payload === null) {
    logFrame('slack-events', null, 'bad_json');
    return json({ error: 'bad_json' }, 400);
  }
  if (payload['type'] === 'url_verification' && typeof payload['challenge'] === 'string') {
    logFrame('slack-events', null, 'url_verification');
    return json({ challenge: payload['challenge'] });
  }
  const removal = removalOf(payload);
  if (removal !== null) {
    const res = await callInstall(rc, removal.teamId, INSTALL_PATHS.revoked, { eventTimeMs: removal.eventTimeMs });
    if (res === null || res.status >= 500) {
      logFrame('slack-events', null, 'revoke_failed');
      return json({ error: 'internal_error' }, 500);
    }
    logFrame('slack-events', null, await outcomeOf(res));
    return json({ ok: true });
  }
  // D-17: everything that is not work for Overdeck is answered here, with no Durable Object call.
  const event = readSlackEvent(payload);
  if (event === null || event.source === 'action') {
    logFrame('slack-events', null, 'ignored');
    return json({ ignored: true });
  }
  return (await forward(rc, 'slack-events', event, text)) ?? json({ ok: true });
};

/**
 * POST /i/slack/interactivity: button clicks (WI-10). The signature covers the raw form body; the
 * event is the form's `payload` JSON, and that JSON text is what the install DO seals (D-7). Slack
 * shows anything but a 200 to the person as a failed click.
 */
export const slackInteractivity: Handler = async (req, rc) => {
  const front = await verified(req, rc, 'slack-interactivity');
  if (front.done) return front.done;
  const payloadText = new URLSearchParams(new TextDecoder().decode(front.raw)).get('payload');
  const payload = payloadText === null ? null : parseObject(payloadText);
  if (payloadText === null || payload === null) {
    logFrame('slack-interactivity', null, 'bad_payload');
    return json({ error: 'bad_payload' }, 400);
  }
  const event = readSlackEvent(payload);
  if (event === null || event.source !== 'action') {
    logFrame('slack-interactivity', null, 'ignored');
    return new Response(null, { status: 200 });
  }
  return (await forward(rc, 'slack-interactivity', event, payloadText)) ?? new Response(null, { status: 200 });
};
