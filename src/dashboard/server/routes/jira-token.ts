/**
 * `POST /api/trackers/jira/token` (PAN-8217 WI-2): checks a Jira API token before it saves it.
 *
 * Admin only (no `route-scopes.ts` row), and never from a channel, as `anywhere-integrations.ts`. The
 * order matters: address, sign-in of the site, e-mail, token, then one `GET /myself` at Jira. Nothing is
 * written before Jira has accepted the token. Then the token goes to `tracker_keys` in config.yaml, and
 * the site's sign-in, if any, is forgotten, so the site uses the token.
 *
 * There is one token for all sites. The saved one may be used again without typing it (`token: null`),
 * but only for a site that Overdeck already sends it to. `jira_base_url` is written only when no
 * registered Jira project names the site itself, so it never redirects a project without a site.
 *
 * A token that Jira refuses answers 422, never 401 or 403, which the page would take for its own
 * sign-in. No answer and no log line holds the token, or text that Jira sent, except the account's name.
 */
import { maskSecret } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { withDeliberateLane } from '../../../lib/network/network-call.js';
import { saveJiraToken } from '../../../lib/settings-api.js';
import { settleWithin } from '../../../lib/time-limit.js';
import { TrackerAuthError } from '../../../lib/tracker/interface.js';
import { JiraRestApi } from '../../../lib/tracker/jira-api.js';
import { canonicalJiraSite, clearBinding, JiraBindingConflictError, jiraBindingsSnapshot } from '../../../lib/tracker/jira-bindings.js';
import { isCloudJiraSite, type JiraProjectConfig } from '../../../lib/tracker/jira-config.js';
import { findJiraProjectsAsync } from '../../../lib/tracker/tracker-projects.js';
import { wakePageStatus } from '../services/page-status-wake.js';
import { errorAnswer, isExpectedGrant, isRecord, jiraBindingChanged, json, parseJsonBody, refuse } from './anywhere-integrations.js';

const ROUTE = 'POST /api/trackers/jira/token';
/** `JiraRestApi` waits and repeats after a 429, which can take minutes. */
export const JIRA_TOKEN_CHECK_LIMIT_MS = 30_000;
const NAME_MAX_CHARS = 100;

export interface JiraTokenResponse {
  readonly site: string;
  /** The account's display name; null when Jira gives none. */
  readonly name: string | null;
  /** What was written, with the token masked. */
  readonly keys: { readonly jira?: string; readonly jira_email?: string; readonly jira_base_url?: string };
}

interface TokenRequest {
  readonly site: string;
  readonly email: string;
  /** Null for the saved one. */
  readonly token: string | null;
  readonly expectedPreviousId: string | null;
}

type Field = 'site' | 'email' | 'token';

/** A refusal that belongs to one field of the form. */
class FieldError extends Error {
  constructor(readonly status: 422 | 502, readonly field: Field, readonly code: string, message: string) {
    super(message);
  }
}

const NO_SITE = new FieldError(422, 'site', 'site_invalid', 'Enter the address of your Jira site, for example https://acme.atlassian.net.');
const NO_EMAIL = new FieldError(422, 'email', 'email_missing', 'Enter the e-mail address of the Atlassian account that made the token.');
const NO_TOKEN = new FieldError(422, 'token', 'token_missing', 'Enter the API token for this site.');

/** Exactly the four fields, trimmed; an empty token is no token, not the saved one. */
function tokenRequestOf(body: unknown): TokenRequest | null {
  if (!isRecord(body) || Object.keys(body).length !== 4) return null;
  const { site, email, token, expectedPreviousId } = body;
  if (typeof site !== 'string' || typeof email !== 'string' || (token !== null && typeof token !== 'string')) return null;
  if (!isExpectedGrant(expectedPreviousId)) return null;
  return { site: site.trim(), email: email.trim(), token: token === null ? null : token.trim(), expectedPreviousId };
}

/** The address as a URL, with https when it names no scheme; null when it cannot be a Jira site. */
function siteUrlOf(site: string): URL | null {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(site) ? site : `https://${site}`);
    const usable = (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '';
    return usable ? url : null;
  } catch {
    return null;
  }
}

/** Refuses when the site's sign-in is not the one the caller saw, or when only the primary may forget it. */
function bindingToForget(origin: string, expectedPreviousId: string | null): boolean {
  const { sites } = jiraBindingsSnapshot();
  const binding = Object.hasOwn(sites, origin) ? sites[origin] : undefined;
  if ((binding?.state === 'selected' ? binding.workspaceId : null) !== expectedPreviousId) throw new JiraBindingConflictError(origin);
  return binding !== undefined;
}

/** The token to try: the typed one, or the saved one for a site that already gets it. */
function usableToken(typed: string | null, saved: string | undefined, siteGetsSaved: boolean): string {
  const token = typed ?? (siteGetsSaved ? saved : undefined);
  // A header takes printable ASCII only. This also refuses the mask that the page shows for a saved token.
  if (!token || !/^[\x21-\x7e]+$/.test(token)) throw NO_TOKEN;
  return token;
}

/** What Jira's failure means for the form. The message of the error holds a fix text for other places. */
function checkFailure(error: unknown, host: string, cloud: boolean): FieldError {
  const unreachable = new FieldError(502, 'site', 'jira_unreachable', `Overdeck could not reach ${host}. Nothing was saved. Try again.`);
  if (!(error instanceof Error)) return unreachable;
  const status = /(?:HTTP |failed: )(\d{3})\b/.exec(error.message)?.[1];
  if (error instanceof TrackerAuthError) {
    if (status === '401') {
      return new FieldError(422, 'token', 'token_refused', `Jira did not accept this e-mail and token. Check both.${cloud ? ' Use a token made with Create API token, not one with scopes.' : ''}`);
    }
    if (status === '403') return new FieldError(422, 'token', 'token_forbidden', `Jira knows this account but refuses it access to ${host}.`);
  }
  return status === '404' ? new FieldError(422, 'site', 'jira_not_found', `There is no Jira at ${host}. Check the address.`) : unreachable;
}

/** One `GET /myself`; the account's display name. */
async function accountName(site: string, token: string, email: string, declared: JiraProjectConfig['deployment']): Promise<string | null> {
  const api = new JiraRestApi({ site, token, email, deployment: declared });
  let cloud = false;
  const check = async (): Promise<unknown> => {
    cloud = (await Effect.runPromise(api.resolveDeployment())) === 'cloud';
    if (cloud && !email) throw NO_EMAIL;
    return Effect.runPromise(api.api<unknown>('GET', '/myself'));
  };
  const host = new URL(site).host;
  let me: unknown;
  try {
    me = await settleWithin(withDeliberateLane(check), JIRA_TOKEN_CHECK_LIMIT_MS, () => new Error('no answer in time'));
  } catch (error) {
    throw error instanceof FieldError ? error : checkFailure(error, host, cloud);
  }
  // Something else than Jira answered.
  if (!isRecord(me)) throw checkFailure(null, host, cloud);
  const shown = typeof me['displayName'] === 'string' ? me['displayName'].replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() : '';
  return [...shown].slice(0, NAME_MAX_CHARS).join('') || null;
}

async function checkAndSave({ site: typedSite, email, token: typedToken, expectedPreviousId }: TokenRequest): Promise<HttpServerResponse.HttpServerResponse> {
  const url = siteUrlOf(typedSite);
  if (url === null) throw NO_SITE;
  const { origin } = url;
  const projects = (await findJiraProjectsAsync()).flatMap(({ config: { jira } }) => (jira?.site && canonicalJiraSite(jira.site) === origin ? [jira] : []));
  const deployment = projects.find((jira) => jira.deployment !== undefined)?.deployment;
  const cloud = deployment === undefined ? isCloudJiraSite(origin) : deployment === 'cloud';
  const site = cloud ? origin : origin + url.pathname.replace(/\/+$/, '');

  if (bindingToForget(origin, expectedPreviousId) && isPeerDashboardProcess()) {
    return json({ error: 'Change this on the main dashboard', code: 'offline' }, 503);
  }
  if (cloud && !email) throw NO_EMAIL;
  const saved = (await loadConfigNoMigration()).config.trackerKeys;
  const siteGetsSaved = projects.length > 0 || (!!saved?.jiraBaseUrl && canonicalJiraSite(saved.jiraBaseUrl) === origin);
  const token = usableToken(typedToken, saved?.jira, siteGetsSaved);

  const name = await accountName(site, token, email, deployment);

  // The check can take 30 s; a sign-in made meanwhile wins, and then nothing is saved.
  const forget = bindingToForget(origin, expectedPreviousId);
  if (forget && isPeerDashboardProcess()) throw new JiraBindingConflictError(origin);
  const written = {
    ...(typedToken === null ? {} : { jira: token }),
    ...(email ? { jira_email: email } : {}),
    ...(projects.length > 0 ? {} : { jira_base_url: site }),
  };
  await saveJiraToken(written);
  if (forget) await clearBinding(origin, expectedPreviousId);
  jiraBindingChanged(expectedPreviousId);
  wakePageStatus('trackerStatus');
  return json({ site, name, keys: { ...written, ...(written.jira ? { jira: maskSecret(written.jira) } : {}) } } satisfies JiraTokenResponse);
}

export const jiraTokenRouteLayer = HttpRouter.add(
  'POST',
  '/api/trackers/jira/token',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const body = tokenRequestOf(parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => ''))));
    if (body === null) return json({ error: 'The body must be { "site": …, "email": …, "token": … or null, "expectedPreviousId": … or null }', code: 'bad_request' }, 400);
    return yield* Effect.promise(() =>
      checkAndSave(body).catch((error: unknown) => (error instanceof FieldError
        ? json({ error: error.message, code: error.code, field: error.field }, error.status)
        : errorAnswer(error, ROUTE, 'jira'))),
    );
  }),
);
