/**
 * `pan doctor` Jira credential check (PAN-5152, FR-10, AC-6).
 *
 * Makes one authenticated `GET myself` call per distinct Jira site among the
 * `tracker: jira` projects and names the fix when the check fails. No Jira
 * project means no rows and no request.
 *
 * A connected Cloud site (PAN-6924) makes the same call through the primary
 * dashboard. Its rows tell a dead sign-in, a missing permission, a stopped
 * dashboard and a lost overdeck.ai connection apart, each with its own fix.
 */

import { Effect } from 'effect';
import { TrackerError } from '../../lib/errors.js';
import { TrackerAuthError } from '../../lib/tracker/interface.js';
import { JiraRestApi } from '../../lib/tracker/jira-api.js';
import { JIRA_RECONNECT_FIX, jiraCredentialFix, resolveJiraCredentials, type JiraCredentials, type JiraProjectConfig } from '../../lib/tracker/jira-config.js';
import { JiraOAuthError } from '../../lib/tracker/jira-request.js';
import { findJiraProjectsAsync } from '../../lib/tracker/tracker-projects.js';

interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface JiraDoctorDeps {
  listJiraProjects?: () => Promise<Array<{ key: string; config: { jira?: JiraProjectConfig } }>>;
  resolveCredentials?: (project: { jira?: JiraProjectConfig }) => Promise<JiraCredentials | null>;
  fetchImpl?: typeof fetch;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String((error as { message?: unknown })?.message ?? error);
}

/** The row of a connected site whose check failed; the errors are already free of provider text. */
function connectedSiteFailure(name: string, error: unknown): CheckResult {
  if (error instanceof TrackerAuthError) {
    return /HTTP 403/.test(error.message)
      ? { name, status: 'error', message: 'Your Jira account has no permission on this site (HTTP 403)', fix: 'Ask a Jira administrator for access to the site.' }
      : { name, status: 'error', message: 'The Jira sign-in no longer works', fix: JIRA_RECONNECT_FIX };
  }
  const oauth = error instanceof TrackerError && error.cause instanceof JiraOAuthError ? error.cause : null;
  switch (oauth?.code) {
    case 'dashboard_unavailable':
      return { name, status: 'warn', message: 'Not checked: the Overdeck dashboard holds this sign-in and is not answering', fix: 'Start the dashboard: pan up' };
    case 'offline':
      return { name, status: 'warn', message: 'Not checked: the dashboard is not connected to overdeck.ai', fix: 'Check the sign-in under Settings → Anywhere, or run: pan account login' };
    default:
      return { name, status: 'warn', message: `Jira site unreachable: ${oauth?.message ?? errorMessage(error)}`, fix: 'Try again in a minute.' };
  }
}

async function checkSite(credentials: JiraCredentials, project: JiraProjectConfig | undefined, fetchImpl?: typeof fetch): Promise<CheckResult> {
  const name = `Jira (${credentials.site})`;
  try {
    const api = new JiraRestApi({ ...credentials, deployment: project?.deployment, fetchImpl });
    const me = await Effect.runPromise(api.api<{ displayName?: string; name?: string }>('GET', '/myself'));
    return { name, status: 'ok', message: `Authenticated as ${me?.displayName ?? me?.name ?? 'unknown user'}` };
  } catch (error) {
    if (credentials.kind === 'oauth') return connectedSiteFailure(name, error);
    if (error instanceof TrackerAuthError) {
      const status = /HTTP (\d+)/.exec(error.message)?.[1];
      return {
        name,
        status: 'error',
        message: status ? `Jira rejected the credentials (HTTP ${status})` : 'Jira Cloud needs an account email with the API token',
        fix: jiraCredentialFix(),
      };
    }
    return {
      name,
      status: 'warn',
      message: `Jira site unreachable: ${errorMessage(error)}`,
      fix: 'Check the site address: jira.site of the project in projects.yaml, or, when the project names none, Settings → Tracker Keys → Connect Jira.',
    };
  }
}

/** One row per distinct Jira site; `[]` when no project uses Jira. */
export async function checkJiraCredentials(deps: JiraDoctorDeps = {}): Promise<CheckResult[]> {
  const listJiraProjects = deps.listJiraProjects ?? findJiraProjectsAsync;
  const resolveCredentials = deps.resolveCredentials ?? resolveJiraCredentials;
  const projects = await listJiraProjects();
  if (projects.length === 0) return [];

  const results: CheckResult[] = [];
  const checkedSites = new Set<string>();
  for (const { key, config } of projects) {
    let credentials: JiraCredentials | null;
    try {
      credentials = await resolveCredentials(config);
    } catch (error) {
      const name = `Jira (${config.jira?.site ?? key})`;
      results.push(error instanceof TrackerAuthError
        ? { name, status: 'error', message: 'Disconnected', fix: JIRA_RECONNECT_FIX }
        : { name, status: 'error', message: errorMessage(error) });
      continue;
    }
    if (!credentials) {
      results.push({
        name: `Jira (${config.jira?.site ?? key})`,
        status: 'error',
        message: 'No Jira API token configured (Jira Cloud also needs the account email and a site URL)',
        fix: jiraCredentialFix(),
      });
      continue;
    }
    if (checkedSites.has(credentials.site)) continue;
    checkedSites.add(credentials.site);
    results.push(await checkSite(credentials, config.jira, deps.fetchImpl));
  }
  return results;
}
