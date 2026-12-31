import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/http';

import { loadConfigSync as loadPanConfig } from '../../../../lib/config.js';
import { loadConfigSync as loadYamlConfig } from '../../../../lib/config-yaml.js';
import { listProjectsSync } from '../../../../lib/projects.js';
import { canonicalJiraSite, jiraBindingsSnapshot } from '../../../../lib/tracker/jira-bindings.js';
import { isCloudJiraSite, type JiraCredentials, type JiraProjectConfig, selectJiraCredentials } from '../../../../lib/tracker/jira-config.js';
import { realToken } from '../../../../lib/user-access.js';
import { currentDirectoryClient } from '../../services/directory-client.js';
import { currentIntegrationInstalls } from '../../services/integration-installs.js';
import { currentJiraOAuthClient } from '../../services/jira-oauth.js';
import { jiraSignInAvailability } from '../../services/jira-sign-in-availability.js';
import type { IssueDataService } from '../../services/issue-data-service.js';
import {
  getLinearApiKey,
  getGitHubConfig,
  getRallyConfig,
} from '../../services/tracker-config.js';
import { jsonResponse } from '../../http-helpers.js';
import { readJsonBody } from './shared.js';

function getIssueDataService(): IssueDataService {
  const { getSharedIssueService } = require('../../services/issue-service-singleton.js');
  return getSharedIssueService();
}

// ─── Route: POST /api/trackers/refresh ───────────────────────────────────────

const postTrackersRefreshRoute = HttpRouter.add(
  'POST',
  '/api/trackers/refresh',
  Effect.promise(async () => {
    try {
      const svc = getIssueDataService();
      await Promise.all([
        svc.invalidateTracker('linear', { operator: true }),
        svc.invalidateTracker('github', { operator: true }),
        svc.invalidateTracker('rally', { operator: true }),
        svc.invalidateTracker('jira', { operator: true }),
      ]);
      return jsonResponse({ success: true });
    }    catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('Error refreshing trackers:', error);
      return jsonResponse({ error: 'Failed to refresh: ' + msg }, { status: 500 });
      }}),
);

/** PAN-6924: how one Jira site is reached, for the banner and Settings. */
export interface JiraSiteStatus {
  /** Null for Jira projects without a site anywhere. */
  readonly site: string | null;
  /** The configured address of `site`, with its path: what the token form needs for `https://host/jira`. */
  readonly address: string | null;
  readonly state: 'connected' | 'needs_reconnect' | 'no_permission' | 'unavailable' | 'signed_out' | 'disconnected' | 'token' | 'missing';
  readonly message: string;
  /**
   * PAN-8217: the one step in Settings that works now: start the Jira sign-in, save an API token, or
   * sign in to overdeck.ai. Null when the site works or Settings cannot help.
   */
  readonly repair: 'sign_in' | 'token' | 'account' | null;
}

const JIRA_SITE_MESSAGES: Readonly<Record<JiraSiteStatus['state'], string>> = {
  connected: 'Connected',
  needs_reconnect: 'Jira no longer accepts this sign-in',
  no_permission: 'Your Jira account has no permission for the last request on this site',
  unavailable: 'The last Jira request did not get through; Overdeck will try again',
  signed_out: 'This machine is signed out of overdeck.ai, which keeps the Jira sign-in',
  disconnected: 'Disconnected',
  token: 'Uses an API token',
  missing: 'This site has no Jira sign-in or API token',
};
const NO_JIRA_SITE_MESSAGE = 'No Jira site is set up yet';
const NO_JIRA_EMAIL_MESSAGE = 'The saved API token needs the e-mail address of its account';

/** A site whose own credentials can work; a refused or failed last request does not make them missing. */
const usableJiraState = (state: JiraSiteStatus['state']): boolean => !['disconnected', 'missing', 'needs_reconnect', 'signed_out'].includes(state);

/**
 * One row per Jira site of the registered projects, from what this process already knows: the
 * bindings, the cached list of sign-ins and the last call with each grant. It waits for no request, so
 * the 60 s poll costs nothing; only a site that needs a repair asks whether overdeck.ai offers the
 * sign-in, which can start a read in the background. The projects with no site anywhere share one row.
 */
function jiraSiteRows(projects: ReadonlyArray<{ jira?: JiraProjectConfig }>, keys: { jira?: string; jiraEmail?: string; jiraBaseUrl?: string } | undefined): JiraSiteStatus[] {
  const rows = new Map<string | null, JiraSiteStatus>();
  for (const { jira } of projects) {
    let named = jira?.site || keys?.jiraBaseUrl;
    let state: JiraSiteStatus['state'];
    let message: string | null = null;
    try {
      const bindings = jiraBindingsSnapshot();
      named ||= bindings.defaultSite ?? undefined;
      const credentials = selectJiraCredentials({ site: named, deployment: jira?.deployment, keys: { token: keys?.jira, email: keys?.jiraEmail }, bindings });
      state = jiraStateOf(credentials);
      if (!named) message = NO_JIRA_SITE_MESSAGE;
      // `resolveJiraCredentials` refuses such a token.
      else if (state === 'token' && !keys?.jiraEmail && isCloudJiraSite(named)) {
        state = 'missing';
        message = NO_JIRA_EMAIL_MESSAGE;
      }
    } catch (error) {
      // The selector throws its tagged error for a disconnected site; anything else is an unreadable file.
      const disconnected = (error as { _tag?: unknown })._tag === 'TrackerAuthError';
      state = disconnected ? 'disconnected' : 'unavailable';
      if (!disconnected && error instanceof Error) message = error.message;
    }
    const site = named ? canonicalJiraSite(named) ?? named : null;
    if (!rows.has(site)) rows.set(site, { site, address: named ?? null, state, message: message ?? JIRA_SITE_MESSAGES[state], repair: jiraRepairOf(state, site, jira?.deployment) });
  }
  return [...rows.values()];
}

/** PAN-8217 D-1. A token works for every site, so it is the answer whenever the sign-in is not known to work. */
function jiraRepairOf(state: JiraSiteStatus['state'], site: string | null, deployment: JiraProjectConfig['deployment']): JiraSiteStatus['repair'] {
  if (state === 'signed_out') return 'account';
  if (state !== 'missing' && state !== 'needs_reconnect' && state !== 'disconnected') return null;
  if (deployment === 'datacenter' || (site !== null && canonicalJiraSite(site) === null)) return 'token';
  // Atlassian signs in to its own hosts only. A site that had a sign-in is Cloud, whatever its host is called.
  if (state === 'missing' && site !== null && deployment === undefined && !isCloudJiraSite(site)) return 'token';
  return jiraSignInAvailability(currentDirectoryClient()?.status().signedIn ?? false) === 'available' ? 'sign_in' : 'token';
}

function jiraStateOf(credentials: JiraCredentials | null): JiraSiteStatus['state'] {
  if (credentials === null) return 'missing';
  if (credentials.kind !== 'oauth') return 'token';
  // No call can work until someone signs in, so this comes before what the last call showed.
  if (currentDirectoryClient()?.status().signedIn === false) return 'signed_out';
  const { workspaceId } = credentials;
  const installs = currentIntegrationInstalls()?.peek() ?? null;
  const grant = installs?.find((install) => install.provider === 'jira' && install.workspaceId === workspaceId);
  if (installs !== null && grant?.status !== 'active') return 'needs_reconnect';
  const outcome = currentJiraOAuthClient()?.lastOutcome(workspaceId) ?? 'ok';
  return outcome === 'ok' ? 'connected' : outcome;
}

/** The body of `GET /api/tracker-status`; `page-status.ts` watches it too (PAN-7177). */
export function trackerStatus() {
  const panConfig = loadPanConfig();
  const yamlConfig = loadYamlConfig();
  const primary = panConfig.trackers?.primary;
  const secondary = panConfig.trackers?.secondary;

  const trackerEnvVars: Record<string, string> = {
    linear: 'LINEAR_API_KEY',
    github: 'GITHUB_TOKEN',
    gitlab: 'GITLAB_TOKEN',
    rally: 'RALLY_API_KEY',
    jira: 'JIRA_API_TOKEN',
  };

  const trackerNames: Record<string, string> = {
    linear: 'Linear',
    github: 'GitHub',
    gitlab: 'GitLab',
    rally: 'Rally',
    jira: 'Jira',
  };

  const configured: Array<{
    type: string;
    name: string;
    hasKey: boolean;
    envVar: string;
    isPrimary: boolean;
    jiraSites?: JiraSiteStatus[];
  }> = [];

  // Only report trackers that have at least one project using them
  const projects = listProjectsSync();
  const cfgs = projects.map(p => p.config as unknown as Record<string, unknown>);
  const trackerHasProjects: Record<string, boolean> = {
    linear: cfgs.some(c => !!c.linear_project),
    github: cfgs.some(c => !!c.github_repo),
    rally: cfgs.some(c => !!c.rally_project),
    gitlab: cfgs.some(c => !!c.gitlab_repo),
    jira: cfgs.some(c => c.tracker === 'jira'),
  };

  const trackersToCheck = [primary, secondary].filter(Boolean) as string[];
  // PAN-5152: Jira is configured per project, never as the global primary.
  if (trackerHasProjects.jira && !trackersToCheck.includes('jira')) trackersToCheck.push('jira');
  const jiraKeys = yamlConfig.config?.trackerKeys;
  const jiraSites = jiraSiteRows(cfgs.filter(c => c.tracker === 'jira') as Array<{ jira?: JiraProjectConfig }>, jiraKeys);
  const jiraHasKey = jiraSites.length > 0 && jiraSites.every((row) => usableJiraState(row.state));
  for (const trackerType of trackersToCheck) {
    // Skip trackers that no project uses
    if (trackerHasProjects[trackerType] === false) continue;

    const envVar = trackerEnvVars[trackerType] || `${trackerType.toUpperCase()}_API_KEY`;
    const hasEnvKey = !!realToken(process.env[envVar]);
    // PAN-5695: the keys live on the merged config (`yamlConfig.config`), as jiraKeys above reads them.
    const hasConfigKey = !!(jiraKeys as Record<string, string | undefined> | undefined)?.[trackerType];

    let hasEnvFileKey = false;
    if (trackerType === 'linear') hasEnvFileKey = !!getLinearApiKey();
    else if (trackerType === 'github') hasEnvFileKey = !!getGitHubConfig();
    else if (trackerType === 'rally') hasEnvFileKey = !!getRallyConfig();

    configured.push({
      type: trackerType,
      name: trackerNames[trackerType] || trackerType,
      hasKey: trackerType === 'jira' ? jiraHasKey : hasEnvKey || hasConfigKey || hasEnvFileKey,
      envVar,
      isPrimary: trackerType === primary,
      ...(trackerType === 'jira' ? { jiraSites } : {}),
    });
  }

  return { primary, secondary, configured };
}

const getTrackerStatusRoute = HttpRouter.add(
  'GET',
  '/api/tracker-status',
  Effect.try({
    try: () => jsonResponse(trackerStatus()),
    catch: (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('Error checking tracker status:', error);
      return jsonResponse(
        { error: 'Failed to check tracker status: ' + msg },
        { status: 500 },
      );
    },
  }),
);

// ─── Route: POST /api/rally/validate ─────────────────────────────────────────

const postRallyValidateRoute = HttpRouter.add(
  'POST',
  '/api/rally/validate',
  Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { apiKey, server, workspace, project } = body as Record<string, string | undefined>;

    if (!apiKey) {
      return jsonResponse({ valid: false, error: 'API key is required' }, { status: 400 });
    }

    return yield* Effect.promise(async () => {
    try {
        const { RallyRestApi } = await import('../../../../lib/tracker/rally-api.js');
        const api = new RallyRestApi({
          apiKey,
          server: server || 'https://rally1.rallydev.com',
        });

        const result = await Effect.runPromise(api.query({
          type: 'artifact',
          fetch: ['FormattedID'],
          query: '((State = "Open"))',
          limit: 1,
          workspace,
          project,
        }));

        return jsonResponse({
          valid: true,
          message: 'Rally connection successful',
          testQueryResult: `Found ${result.QueryResult.TotalResultCount} artifacts`,
        });
      }    catch (err: unknown) {
        const error = err instanceof Error ? err : new Error(String(err));
        const isAuthError =
          error.message?.includes('Unauthorized') || error.message?.includes('401');
        const isParseError = error.message?.includes('Could not parse');
        return jsonResponse(
          {
            valid: false,
            error: error.message,
            errorType: isAuthError ? 'auth' : isParseError ? 'query' : 'network',
          },
          { status: 400 },
        );
        }})
  }),
);

export const trackersRouteLayer = Layer.mergeAll(
  postTrackersRefreshRoute,
  getTrackerStatusRoute,
  postRallyValidateRoute,
);
