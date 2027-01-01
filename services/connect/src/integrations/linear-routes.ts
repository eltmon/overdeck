/**
 * The Linear install flow on the connect Worker (PRD PAN-6140 WI-9, FR-3, FR-4, D-6140-3).
 *
 * `/i/linear/install` → account.overdeck.ai's owner check (PAN-6957, install-owner.ts) → `/i/linear/owner`
 * → Linear `scope=read` authorization → `/i/linear/identify` (who approves: the user token is read and
 * revoked at once) → Linear `actor=app` authorization → `/i/linear/callback` (exchange, organization
 * check, install). One single-use state binds the steps: `<doId>.<nonce>`, the account Durable Object's
 * id and 32 hex of nonce. The account DO holds only the nonce's SHA-256, but the raw state also travels
 * to account.overdeck.ai. `/identify` and `/callback` need the owner cookie of the browser that passed
 * the owner check (without it the state is spent and no Linear code is exchanged); `/callback` clears
 * it only once the state has accepted it, so an older link's callback never clears a newer install's
 * cookie (PAN-6972).
 *
 * Pages are plain HTML with every interpolated value escaped and `default-src 'none'`. No response
 * body or log line carries a code, a nonce or a token (NFR-1).
 *
 * `POST /i/linear/webhook` (WI-10, FR-1, FR-2) is the one webhook URL of the Linear app: capped read,
 * HMAC check, timestamp check, a per-organization rate limit, then the workspace's install DO. It
 * makes no request to Linear (NFR-2) and logs only outcomes, never a body field.
 */
import { INTEGRATION_BODY_MAX_BYTES } from '../../../../packages/contracts/src/connect.ts';
import type { IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import type { LinearConfig } from '../env.ts';
import { INSTALL_PATHS, parseLinearConfig } from '../env.ts';
import { json } from '../http.ts';
import { timingSafeEqualHex } from '../inbox.ts';
import { bytesToHex } from '../fingerprint.ts';
import { readCapped } from '../inbox-intake.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import type { LinearApiContext, LinearTokens } from './linear-api.ts';
import { appIdentity, exchangeCode, linearAuthorizeUrl, LinearOAuthError, revokeToken, viewerIdentity } from './linear-api.ts';
import { readAnswer } from './install-base.ts';
import type { InstallState } from './install-state.ts';
import { clearOwnerCookie, otherBrowser, ownerBrowserHash, refuseOtherBrowser, startOwnerCheck } from './install-owner.ts';
import { integrationStateOp, redirect, stateOf } from './install-state.ts';
import { htmlPage } from './pages.ts';

export { escapeHtml, htmlPage } from './pages.ts';

const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const MAX_NAME_CHARS = 128;
/** FR-1: a webhook whose `webhookTimestamp` is further than this from now is refused. */
export const WEBHOOK_MAX_SKEW_MS = 60_000;
const SIGNATURE_RE = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex -- names must not carry control characters
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

export const PAGE_TEXT = {
  expired: 'This install link has expired. Start again from Overdeck Settings → Anywhere → Integrations.',
  cancelled: 'Install cancelled. Nothing was stored.',
  wrongWorkspace:
    'You approved Overdeck in a different Linear workspace than the one you signed in to. Start again and pick the same workspace both times.',
  installed: (workspace: string) => `Overdeck is installed in ${workspace}. Delegate an issue to Overdeck, or mention it, to start.`,
  unavailable: 'Linear did not answer. Start again in a minute from Overdeck Settings → Anywhere → Integrations.',
} as const;

const expiredPage = (): Response => htmlPage(400, 'Install link expired', PAGE_TEXT.expired);
const cancelledPage = (): Response => htmlPage(200, 'Install cancelled', PAGE_TEXT.cancelled);
const unavailablePage = (): Response => htmlPage(502, 'Linear did not answer', PAGE_TEXT.unavailable);

/** A Linear name made to fit the install record: no control characters, trimmed, at most 128 characters. */
export function cleanName(value: string, fallback: string): string {
  const cleaned = value.replace(CONTROL_RE, '').trim().slice(0, MAX_NAME_CHARS).trim();
  return cleaned === '' ? fallback : cleaned;
}

/** The shared front of every step: configuration, then the state. */
async function begin(req: Request, rc: RequestContext): Promise<
  { done: Response } | { done: null; config: LinearConfig; api: LinearApiContext; url: URL; state: InstallState }
> {
  const config = parseLinearConfig(rc.env);
  if (config === null) return { done: json({ error: 'linear_not_configured' }, 503) };
  const url = new URL(req.url);
  const state = await stateOf(rc, url);
  if (state === null) return { done: expiredPage() };
  return { done: null, config, api: { fetch: rc.deps.fetch, config }, url, state };
}

/** Revokes both tokens of a grant the flow will not keep (best effort). */
async function discard(api: LinearApiContext, tokens: LinearTokens): Promise<void> {
  await revokeToken(api, tokens.refreshToken);
  await revokeToken(api, tokens.accessToken);
}

/**
 * GET /i/linear/install?state=…: bind the link to this browser and send it to account.overdeck.ai's owner check
 * (PAN-6957); `/i/linear/owner` then starts the first, user-actor authorization (`scope=read`).
 */
export const linearInstall: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const started = await startOwnerCheck(rc, front.state, 'linear');
  if (started === null) {
    logFrame('linear-install', null, 'expired');
    return expiredPage();
  }
  logFrame('linear-install', null, 'owner_check');
  return started;
};

/**
 * PAN-6957 D-9: the owner cookie's hash, or the refusal: without the cookie the state is spent and the
 * "other browser" page answers, before any Linear request.
 */
async function ownerOf(req: Request, state: InstallState, frame: string): Promise<{ browserHash: string } | { done: Response }> {
  const browserHash = await ownerBrowserHash(req, 'linear');
  if (browserHash !== null) return { browserHash };
  logFrame(frame, null, 'other_browser');
  return { done: await refuseOtherBrowser(state, 'linear') };
}

/** The page for a state op that did not answer 200: 403 not_owner (already spent by the DO) or expired. */
function refused(status: number, frame: string): Response {
  logFrame(frame, null, status === 403 ? 'other_browser' : 'expired');
  return status === 403 ? otherBrowser() : expiredPage();
}

/** GET /i/linear/identify?code=…&state=…: read who approved, revoke that token, then ask for the app install. */
export const linearIdentify: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const { config, api, url, state } = front;
  const owner = await ownerOf(req, state, 'linear-identify');
  if ('done' in owner) return owner.done;
  const { browserHash } = owner;
  if (url.searchParams.has('error')) {
    const spent = await integrationStateOp(state, 'linear', { op: 'consume', browserHash });
    if (spent.status === 403) return refused(403, 'linear-identify');
    logFrame('linear-identify', null, 'cancelled');
    return cancelledPage();
  }
  const code = url.searchParams.get('code');
  if (!code) return refused(404, 'linear-identify');
  const peeked = await integrationStateOp(state, 'linear', { op: 'peek', stage: 'new', browserHash });
  if (peeked.status !== 200) return refused(peeked.status, 'linear-identify');
  let tokens: LinearTokens;
  try {
    tokens = await exchangeCode(api, code, `${rc.config.publicBaseUrl}/i/linear/identify`);
  } catch (err) {
    logFrame('linear-identify', null, err instanceof LinearOAuthError ? 'code_refused' : 'unavailable');
    return err instanceof LinearOAuthError ? expiredPage() : unavailablePage();
  }
  let viewer: Awaited<ReturnType<typeof viewerIdentity>>;
  try {
    viewer = await viewerIdentity(api, tokens.accessToken);
  } catch {
    logFrame('linear-identify', null, 'unavailable');
    return unavailablePage();
  } finally {
    // D-6140-3: the user token only identifies the installer; it is never kept.
    await discard(api, tokens);
  }
  if (!ID_RE.test(viewer.id) || !ID_RE.test(viewer.organization.id)) {
    logFrame('linear-identify', null, 'bad_identity');
    return unavailablePage();
  }
  const identified = await integrationStateOp(state, 'linear', {
    op: 'identify',
    browserHash,
    installer: { id: viewer.id, name: cleanName(viewer.name, 'Linear user') } satisfies IntegrationUser,
    workspaceId: viewer.organization.id,
    workspaceName: cleanName(viewer.organization.name, 'Linear workspace'),
  });
  if (identified.status !== 200) return refused(identified.status, 'linear-identify');
  logFrame('linear-identify', null, 'identified');
  return redirect(linearAuthorizeUrl(config, `${rc.config.publicBaseUrl}/i/linear/callback`, state.raw, true));
};

/** GET /i/linear/callback?code=…&state=…: exchange the app code, check the organization, install. Clears the owner cookie only once the state has accepted it (D-9, PAN-6972). */
export const linearCallback: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const { api, url, state } = front;
  const owner = await ownerOf(req, state, 'linear-callback');
  if ('done' in owner) return owner.done;
  const { browserHash } = owner;
  if (url.searchParams.has('error')) {
    const spent = await integrationStateOp(state, 'linear', { op: 'consume', browserHash });
    if (spent.status === 403) return refused(403, 'linear-callback');
    logFrame('linear-callback', null, 'cancelled');
    return spent.status === 200 ? clearOwnerCookie(cancelledPage(), 'linear') : cancelledPage();
  }
  const code = url.searchParams.get('code');
  if (!code) return refused(404, 'linear-callback');
  const peeked = await integrationStateOp(state, 'linear', { op: 'peek', stage: 'identified', browserHash });
  if (peeked.status !== 200) return refused(peeked.status, 'linear-callback');
  return clearOwnerCookie(await finish(rc, api, state, browserHash, code), 'linear');
};

/** The callback once the state has accepted this browser's cookie: exchange the app code, check the organization, install. */
async function finish(rc: RequestContext, api: LinearApiContext, state: InstallState, browserHash: string, code: string): Promise<Response> {
  let tokens: LinearTokens;
  try {
    tokens = await exchangeCode(api, code, `${rc.config.publicBaseUrl}/i/linear/callback`);
  } catch (err) {
    logFrame('linear-callback', null, err instanceof LinearOAuthError ? 'code_refused' : 'unavailable');
    return err instanceof LinearOAuthError ? expiredPage() : unavailablePage();
  }
  let app: Awaited<ReturnType<typeof appIdentity>>;
  try {
    app = await appIdentity(api, tokens.accessToken);
  } catch {
    await discard(api, tokens);
    logFrame('linear-callback', null, 'unavailable');
    return unavailablePage();
  }
  // Single use: whatever happens next, this state is spent.
  const consumed = await integrationStateOp(state, 'linear', { op: 'consume', browserHash });
  const installer = consumed.body['installer'] as IntegrationUser | null | undefined;
  const environmentId = consumed.body['environmentId'];
  if (consumed.status !== 200 || !installer || typeof environmentId !== 'string') {
    await discard(api, tokens);
    return refused(consumed.status === 403 ? 403 : 404, 'linear-callback');
  }
  if (app.organization.id !== consumed.body['workspaceId'] || !ID_RE.test(app.appUserId)) {
    await discard(api, tokens);
    logFrame('linear-callback', environmentId, 'wrong_workspace');
    return htmlPage(400, 'Different Linear workspace', PAGE_TEXT.wrongWorkspace);
  }
  const workspaceName = cleanName(app.organization.name, typeof consumed.body['workspaceName'] === 'string' ? consumed.body['workspaceName'] : 'Linear workspace');
  const installStub = rc.env.INSTALLS.get(rc.env.INSTALLS.idFromName(`linear:${app.organization.id}`));
  const res = await installStub.fetch('https://install' + INSTALL_PATHS.install, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountDoId: state.accountDoId,
      environmentId,
      workspaceId: app.organization.id,
      workspaceName,
      appUserId: app.appUserId,
      installer,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
    }),
  });
  const answer = await readAnswer(res);
  if (res.status !== 200) {
    // An earlier install of this workspace goes on, and Linear does not say whether revoking one pair of
    // an app's tokens spares the other pair of the same workspace. So these stay unrevoked (PAN-7695 D-5).
    if (answer['kept'] !== true) await discard(api, tokens);
    logFrame('linear-callback', environmentId, `install_failed_${res.status}`);
    return unavailablePage();
  }
  logFrame('linear-callback', environmentId, 'installed');
  return htmlPage(200, 'Overdeck installed', PAGE_TEXT.installed(workspaceName));
}

/** Hex HMAC-SHA256 of the raw body with the app's webhook signing secret. */
async function webhookSignature(secret: string, body: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, body)));
}

/** Which install DO path a verified payload goes to, or null when the Worker ignores it (FR-2). */
function dispatchOf(payload: Record<string, unknown>, text: string): { path: string; body: Record<string, unknown> } | null {
  const type = payload['type'];
  const action = payload['action'];
  if (type === 'AgentSessionEvent' && (action === 'created' || action === 'prompted')) {
    return { path: INSTALL_PATHS.event, body: { kind: action, body: text } };
  }
  if (type === 'OAuthApp' && action === 'revoked') {
    return { path: INSTALL_PATHS.revoked, body: { oauthClientId: payload['oauthClientId'] } };
  }
  return null;
}

/** POST /i/linear/webhook: every Linear workspace's events for the Overdeck app. */
export const linearWebhook: Handler = async (req, rc) => {
  const config = parseLinearConfig(rc.env);
  if (config === null) return json({ error: 'linear_not_configured' }, 503);
  const read = await readCapped(req, INTEGRATION_BODY_MAX_BYTES);
  if (!read.ok) {
    logFrame('linear-webhook', null, 'too_large');
    return json({ error: 'too_large' }, 413);
  }
  const signature = (req.headers.get('Linear-Signature') ?? '').trim().toLowerCase();
  if (!SIGNATURE_RE.test(signature) || !timingSafeEqualHex(signature, await webhookSignature(config.webhookSecret, read.body))) {
    logFrame('linear-webhook', null, 'bad_signature');
    return json({ error: 'bad_signature' }, 401);
  }
  const text = new TextDecoder().decode(read.body);
  let payload: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object');
    payload = value as Record<string, unknown>;
  } catch {
    logFrame('linear-webhook', null, 'bad_json');
    return json({ error: 'bad_json' }, 400);
  }
  const timestamp = payload['webhookTimestamp'];
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || Math.abs(rc.deps.now() - timestamp) > WEBHOOK_MAX_SKEW_MS) {
    logFrame('linear-webhook', null, 'stale');
    return json({ error: 'stale' }, 401);
  }
  const organizationId = payload['organizationId'];
  if (typeof organizationId !== 'string' || !ID_RE.test(organizationId)) {
    logFrame('linear-webhook', null, 'bad_request');
    return json({ error: 'bad_request' }, 400);
  }
  if (rc.env.INTEGRATION_LIMIT) {
    const { success } = await rc.env.INTEGRATION_LIMIT.limit({ key: organizationId });
    if (!success) {
      logFrame('linear-webhook', null, 'rate_limited');
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
    }
  }
  const dispatch = dispatchOf(payload, text);
  if (dispatch === null) {
    logFrame('linear-webhook', null, 'ignored');
    return json({ ignored: true });
  }
  let res: Response;
  try {
    res = await rc.env.INSTALLS.get(rc.env.INSTALLS.idFromName(`linear:${organizationId}`)).fetch('https://install' + dispatch.path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dispatch.body),
    });
  } catch {
    logFrame('linear-webhook', null, 'install_unreachable');
    return json({ error: 'internal_error' }, 500);
  }
  let outcome = `status_${res.status}`;
  try {
    const answer: unknown = await res.json();
    const value = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>)['outcome'] : undefined;
    if (typeof value === 'string' && /^[a-z_]{1,32}$/.test(value)) outcome = value;
  } catch {
    // Logged by status.
  }
  logFrame('linear-webhook', null, outcome);
  // A failed forward must be retried by Linear (D-6140-7: its dedupe key was not recorded).
  if (res.status >= 500) return json({ error: 'internal_error' }, 500);
  return json({ ok: true });
};
