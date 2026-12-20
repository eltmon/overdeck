/**
 * The Jira sign-in routes on the connect Worker (PRD PAN-6924 WI-2, D-3, D-5).
 *
 * `/i/jira/install` → Atlassian's consent screen → `/i/jira/callback` (exchange, one verified site,
 * the person, install). One single-use 15-minute state binds the two steps, exactly as for Slack
 * (slack-routes.ts): `<doId>.<nonce>`, with every state call naming `provider: 'jira'`. The callback
 * consumes the state **before** it exchanges the code, a denial included.
 *
 * Jira acts as a person, so a grant belongs to one person, on one target machine of one account, at
 * one site. `jiraWorkspaceId` is the only place that key is made (D-3). A consent that reaches no
 * Jira site, or more than one, is refused with an explanation; the first result is never taken.
 *
 * Pages are static: the site and the person's name are the only values in them, escaped. No page or
 * log line carries a code, a state, a token or Atlassian's text.
 */
import type { JiraConfig } from '../env.ts';
import { HDR_PROVIDER, INSTALL_PATHS, INTERNAL, jiraInstallsOpen, parseJiraConfig } from '../env.ts';
import { json } from '../http.ts';
import { sha256Hex } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import type { JiraApiContext, JiraFailure } from './jira-api.ts';
import { exchangeJiraCode, JIRA_PATHS, jiraAuthorizeUrl, listJiraSites, readJiraIdentity } from './jira-api.ts';
import { cleanName, htmlPage } from './linear-routes.ts';
import type { InstallState } from './slack-routes.ts';
import { redirect, stateOf } from './slack-routes.ts';

const START_AGAIN = 'Start again from Overdeck Settings → Tracker Keys.';
const APPROVE_ONE = 'On the Atlassian page, open the site list, choose the one Jira site you want Overdeck to use, and approve.';

export const JIRA_PAGE_TEXT = {
  expired: `This sign-in link has expired. ${START_AGAIN}`,
  cancelled: 'Sign-in cancelled. Nothing was stored, and your current Jira connections are unchanged.',
  oneSite: `Overdeck connects one Jira site at a time, and this approval did not name exactly one. ${START_AGAIN} ${APPROVE_ONE}`,
  permission: `Overdeck did not get the access it needs on that Jira site. ${START_AGAIN} ${APPROVE_ONE} If it happens again, ask your Jira administrator whether apps are blocked or your account can open Jira.`,
  unavailable: `The sign-in could not be finished. Nothing was changed. ${START_AGAIN}`,
  paused: 'New Jira sign-ins are paused for now. Jira sites that are already connected keep working.',
  connected: (site: string, person: string) => `${site} is connected as ${person}. Return to Overdeck to start using it.`,
} as const;

const expiredPage = (): Response => htmlPage(400, 'Sign-in link expired', JIRA_PAGE_TEXT.expired);
const unavailablePage = (): Response => htmlPage(502, 'Jira sign-in not finished', JIRA_PAGE_TEXT.unavailable);
const permissionPage = (): Response => htmlPage(400, 'Jira access is missing', JIRA_PAGE_TEXT.permission);

/**
 * D-3: the key of one grant. It covers the overdeck.ai account, the target machine, the Atlassian
 * person and the site, so two coworkers at one site, or one person on two machines, never share one.
 */
export function jiraWorkspaceId(accountDoId: string, environmentId: string, accountId: string, cloudId: string): Promise<string> {
  return sha256Hex(JSON.stringify([accountDoId, environmentId, accountId, cloudId]));
}

/** One account DO state op for a Jira state; null unless it succeeded. */
async function stateOp(state: InstallState, body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const res = await state.stub.fetch('https://directory' + INTERNAL.integrationState, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, provider: 'jira', nonceHash: state.nonceHash }),
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    return null;
  }
  return (await res.json()) as Record<string, unknown>;
}

const notConfigured = (): Response => json({ error: 'jira_not_configured' }, 503);
const callbackUrl = (rc: RequestContext): string => `${rc.config.publicBaseUrl}${JIRA_PATHS.callback}`;

/** GET /i/jira/install?state=…: send the person to Atlassian's consent screen. */
export const jiraInstall: Handler = async (req, rc) => {
  const config = parseJiraConfig(rc.env);
  if (config === null) return notConfigured();
  if (!jiraInstallsOpen(rc.env)) return htmlPage(503, 'Jira sign-in is paused', JIRA_PAGE_TEXT.paused);
  const state = await stateOf(rc, new URL(req.url));
  if (state === null || (await stateOp(state, { op: 'peek', stage: 'new' })) === null) {
    logFrame('jira-install', null, 'expired');
    return expiredPage();
  }
  logFrame('jira-install', null, 'redirected');
  return redirect(jiraAuthorizeUrl(config, callbackUrl(rc), state.raw));
};

/** GET /i/jira/callback?code=…&state=…: spend the state, then exchange, verify and install. */
export const jiraCallback: Handler = async (req, rc) => {
  const config = parseJiraConfig(rc.env);
  if (config === null) return notConfigured();
  const url = new URL(req.url);
  const state = await stateOf(rc, url);
  // Single use, spent before anything else, so a spent, denied or foreign link never mints a token.
  const consumed = state === null ? null : await stateOp(state, { op: 'consume' });
  const environmentId = consumed?.['environmentId'];
  if (state === null || typeof environmentId !== 'string') {
    logFrame('jira-callback', null, 'expired');
    return expiredPage();
  }
  if (url.searchParams.has('error')) {
    logFrame('jira-callback', environmentId, 'cancelled');
    return htmlPage(200, 'Sign-in cancelled', JIRA_PAGE_TEXT.cancelled);
  }
  const codes = url.searchParams.getAll('code');
  const code = codes[0];
  if (codes.length !== 1 || !code) {
    logFrame('jira-callback', environmentId, 'bad_code');
    return expiredPage();
  }
  return finish(rc, config, state, environmentId, code);
};

async function finish(rc: RequestContext, config: JiraConfig, state: InstallState, environmentId: string, code: string): Promise<Response> {
  const api: JiraApiContext = { fetch: rc.deps.fetch, config };
  const stop = (step: string, failure: JiraFailure, page: () => Response): Response => {
    logFrame('jira-callback', environmentId, `${step}_${failure.kind}`);
    return page();
  };

  const grant = await exchangeJiraCode(api, code, callbackUrl(rc));
  if (grant.kind !== 'ok') return stop('code', grant, grant.kind === 'invalid_grant' ? expiredPage : unavailablePage);
  const { accessToken, refreshToken, expiresIn } = grant.value;

  const resources = await listJiraSites(api, accessToken);
  if (resources.kind !== 'ok') return stop('sites', resources, unavailablePage);
  const [site, ...others] = resources.value.sites;
  if (site === undefined || others.length > 0 || resources.value.rejected > 0) {
    logFrame('jira-callback', environmentId, 'not_one_site');
    return htmlPage(400, 'Choose one Jira site', JIRA_PAGE_TEXT.oneSite);
  }
  if (!site.complete) {
    logFrame('jira-callback', environmentId, 'missing_scope');
    return permissionPage();
  }

  const identity = await readJiraIdentity(api, accessToken, site.cloudId);
  if (identity.kind !== 'ok') {
    const refused = identity.kind === 'service_fault' && (identity.status === 401 || identity.status === 403);
    return stop('identity', identity, refused ? permissionPage : unavailablePage);
  }

  const { accountId } = identity.value;
  const displayName = cleanName(identity.value.displayName, 'Jira user');
  const workspaceId = await jiraWorkspaceId(state.accountDoId, environmentId, accountId, site.cloudId);
  const res = await rc.env.INSTALLS.get(rc.env.INSTALLS.idFromName(`jira:${workspaceId}`)).fetch('https://install' + INSTALL_PATHS.install, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [HDR_PROVIDER]: 'jira' },
    body: JSON.stringify({
      accountDoId: state.accountDoId, environmentId, workspaceId,
      site: site.site, cloudId: site.cloudId, accountId, displayName,
      accessToken, refreshToken, expiresIn,
    }),
  });
  await res.body?.cancel();
  if (res.status !== 200) {
    logFrame('jira-callback', environmentId, `install_failed_${res.status}`);
    return unavailablePage();
  }
  logFrame('jira-callback', environmentId, 'connected');
  return htmlPage(200, 'Jira connected', JIRA_PAGE_TEXT.connected(site.site, displayName));
}
