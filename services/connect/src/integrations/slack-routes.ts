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
 * Pages are plain HTML with every interpolated value escaped and `default-src 'none'`. No response
 * body or log line carries a code, a nonce, a signature, a token or a body field (NFR-2).
 */
import type { IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import type { SlackConfig } from '../env.ts';
import { HDR_PROVIDER, INSTALL_PATHS, INTERNAL, parseSlackConfig } from '../env.ts';
import { json } from '../http.ts';
import { sha256Hex } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import { cleanName, htmlPage } from './linear-routes.ts';
import type { SlackApiContext, SlackGrant } from './slack-api.ts';
import { exchangeSlackCode, SLACK_AUTHORIZE_URL, SLACK_BOT_SCOPES, SLACK_PATHS, SlackApiError, slackUserName } from './slack-api.ts';

const STATE_RE = /^([0-9a-f]{64})\.([0-9a-f]{32})$/;
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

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

interface InstallState {
  /** The state exactly as Slack echoes it back. */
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

function redirect(location: string): Response {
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
