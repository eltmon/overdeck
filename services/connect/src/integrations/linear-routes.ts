/**
 * The Linear install flow on the connect Worker (PRD PAN-6140 WI-9, FR-3, FR-4, D-6140-3).
 *
 * `/i/linear/install` → Linear `scope=read` authorization → `/i/linear/identify` (who approves: the
 * user token is read and revoked at once) → Linear `actor=app` authorization → `/i/linear/callback`
 * (exchange, organization check, install). One single-use state binds the three steps: `<doId>.<nonce>`,
 * the account Durable Object's id and 32 hex of nonce; only the nonce's SHA-256 leaves this module.
 *
 * Pages are plain HTML with every interpolated value escaped and `default-src 'none'`. No response
 * body or log line carries a code, a nonce or a token (NFR-1).
 */
import type { IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import type { LinearConfig } from '../env.ts';
import { INSTALL_PATHS, INTERNAL, parseLinearConfig } from '../env.ts';
import { json } from '../http.ts';
import { sha256Hex } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import type { LinearApiContext, LinearTokens } from './linear-api.ts';
import {
  appIdentity,
  exchangeCode,
  LINEAR_APP_SCOPES,
  LINEAR_AUTHORIZE_URL,
  LinearOAuthError,
  revokeToken,
  viewerIdentity,
} from './linear-api.ts';

const STATE_RE = /^([0-9a-f]{64})\.([0-9a-f]{32})$/;
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const MAX_NAME_CHARS = 128;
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

/** An HTML page with no script, no external resource and every value escaped. */
export function htmlPage(status: number, title: string, message: string): Response {
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5}h1{font-size:1.25rem}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
</body>
</html>
`;
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

const expiredPage = (): Response => htmlPage(400, 'Install link expired', PAGE_TEXT.expired);
const cancelledPage = (): Response => htmlPage(200, 'Install cancelled', PAGE_TEXT.cancelled);
const unavailablePage = (): Response => htmlPage(502, 'Linear did not answer', PAGE_TEXT.unavailable);

/** A Linear name made to fit the install record: no control characters, trimmed, at most 128 characters. */
export function cleanName(value: string, fallback: string): string {
  const cleaned = value.replace(CONTROL_RE, '').trim().slice(0, MAX_NAME_CHARS).trim();
  return cleaned === '' ? fallback : cleaned;
}

interface InstallState {
  /** The state exactly as Linear echoes it back. */
  readonly raw: string;
  readonly accountDoId: string;
  readonly nonceHash: string;
  readonly stub: DurableObjectStub;
}

async function stateOf(rc: RequestContext, url: URL): Promise<InstallState | null> {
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

async function stateOp(state: InstallState, body: Record<string, unknown>): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const res = await state.stub.fetch('https://directory' + INTERNAL.integrationState, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, nonceHash: state.nonceHash }),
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

function authorizeUrl(config: LinearConfig, redirectUri: string, state: string, app: boolean): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: app ? LINEAR_APP_SCOPES : 'read',
    state,
  });
  if (app) {
    params.set('actor', 'app');
    params.set('prompt', 'consent');
  }
  return `${LINEAR_AUTHORIZE_URL}?${params.toString()}`;
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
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

/** GET /i/linear/install?state=…: the first, user-actor authorization (`scope=read`). */
export const linearInstall: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const { config, state } = front;
  if (!(await stateOp(state, { op: 'peek', stage: 'new' })).ok) {
    logFrame('linear-install', null, 'expired');
    return expiredPage();
  }
  return redirect(authorizeUrl(config, `${rc.config.publicBaseUrl}/i/linear/identify`, state.raw, false));
};

/** GET /i/linear/identify?code=…&state=…: read who approved, revoke that token, then ask for the app install. */
export const linearIdentify: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const { config, api, url, state } = front;
  if (url.searchParams.has('error')) {
    await stateOp(state, { op: 'consume' });
    logFrame('linear-identify', null, 'cancelled');
    return cancelledPage();
  }
  const code = url.searchParams.get('code');
  if (!code || !(await stateOp(state, { op: 'peek', stage: 'new' })).ok) {
    logFrame('linear-identify', null, 'expired');
    return expiredPage();
  }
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
  const identified = await stateOp(state, {
    op: 'identify',
    installer: { id: viewer.id, name: cleanName(viewer.name, 'Linear user') } satisfies IntegrationUser,
    workspaceId: viewer.organization.id,
    workspaceName: cleanName(viewer.organization.name, 'Linear workspace'),
  });
  if (!identified.ok) {
    logFrame('linear-identify', null, 'expired');
    return expiredPage();
  }
  logFrame('linear-identify', null, 'identified');
  return redirect(authorizeUrl(config, `${rc.config.publicBaseUrl}/i/linear/callback`, state.raw, true));
};

/** GET /i/linear/callback?code=…&state=…: exchange the app code, check the organization, install. */
export const linearCallback: Handler = async (req, rc) => {
  const front = await begin(req, rc);
  if (front.done) return front.done;
  const { api, url, state } = front;
  if (url.searchParams.has('error')) {
    await stateOp(state, { op: 'consume' });
    logFrame('linear-callback', null, 'cancelled');
    return cancelledPage();
  }
  const code = url.searchParams.get('code');
  if (!code || !(await stateOp(state, { op: 'peek', stage: 'identified' })).ok) {
    logFrame('linear-callback', null, 'expired');
    return expiredPage();
  }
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
  const consumed = await stateOp(state, { op: 'consume' });
  const installer = consumed.body['installer'] as IntegrationUser | null | undefined;
  const environmentId = consumed.body['environmentId'];
  if (!consumed.ok || !installer || typeof environmentId !== 'string') {
    await discard(api, tokens);
    logFrame('linear-callback', null, 'expired');
    return expiredPage();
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
  await res.body?.cancel();
  if (res.status !== 200) {
    await discard(api, tokens);
    logFrame('linear-callback', environmentId, `install_failed_${res.status}`);
    return unavailablePage();
  }
  logFrame('linear-callback', environmentId, 'installed');
  return htmlPage(200, 'Overdeck installed', PAGE_TEXT.installed(workspaceName));
};
