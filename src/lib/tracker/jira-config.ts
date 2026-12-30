/**
 * Jira configuration types (PAN-5152).
 *
 * `JiraProjectConfig` is the optional `jira:` block a `tracker: jira` project
 * carries in `projects.yaml`. The Jira project key is the project's
 * `issue_prefix`, so it has no field here. `JiraCredentials` is what the Jira
 * client authenticates with: a token, or a Jira Cloud grant connected with
 * Connect Jira (PAN-6924), which names the grant and never holds its token.
 */

import type { CanonicalState } from '../../core/state-mapping.js';
import { loadConfigNoMigration, loadConfigSync } from '../config-yaml.js';
import { displayPath } from '../projects/path-containment.js';
import { userAccess } from '../user-access.js';
import { TrackerAuthError } from './interface.js';
import { canonicalJiraSite, jiraBindingsSnapshot, type JiraBindings } from './jira-bindings.js';

/** The per-project `jira:` block in `projects.yaml`. */
export interface JiraProjectConfig {
  /** Jira site URL, e.g. `https://acme.atlassian.net`. Falls back to the Settings site URL. */
  site?: string;
  /** Overrides deployment detection. */
  deployment?: 'cloud' | 'datacenter';
  /** Jira status name per canonical state, merged over the state-mapping defaults. */
  status_map?: Partial<Record<CanonicalState | 'in_planning', string>>;
}

/** An API token for one site. Cloud requires `email`; Data Center ignores it. */
export interface JiraTokenCredentials {
  kind?: 'token';
  token: string;
  email?: string;
  site: string;
}

/** A connected Jira Cloud site (PAN-6924); requests go through the OAuth transport (`jira-request.ts`). */
export interface JiraOAuthCredentials {
  kind: 'oauth';
  site: string;
  cloudId: string;
  workspaceId: string;
}

/** Resolved Jira credentials for one site. */
export type JiraCredentials = JiraTokenCredentials | JiraOAuthCredentials;

/** The fix to show when a connected site no longer accepts its sign-in. */
export const JIRA_RECONNECT_FIX = 'Reconnect Jira under Settings → Tracker Keys.';

/** The fix to show when Jira credentials are missing or rejected. */
export function jiraCredentialFix(): string {
  return `Jira Cloud: choose Connect Jira under Settings → Tracker Keys. If it is not offered there, set JIRA_API_TOKEN, JIRA_EMAIL and JIRA_BASE_URL in ${displayPath(userAccess().envFile)}, or fill the Jira rows. `
    + 'Jira Data Center: set JIRA_API_TOKEN to a personal access token and JIRA_BASE_URL the same way.';
}

/** What a disconnected site answers until it is reconnected or put back on its token (PAN-6924 D-13). */
export function jiraDisconnectedError(site: string): TrackerAuthError {
  return new TrackerAuthError({
    tracker: 'jira',
    message: `${site} is disconnected from Jira. ${JIRA_RECONNECT_FIX} To go back to an API token, choose Use an API token instead there.`,
  });
}

/**
 * The site where this project's Jira issues live, as origin plus path without a last slash, so never
 * with a user name. It takes the sites in the order of `resolveJiraCredentials`. Null when it cannot
 * be told: the project list, which sends it (PAN-8088), must not fail for this. Do not use
 * `normalizeJiraSite` of `jira-api.ts`: that file imports this one.
 */
export function jiraSiteOf(project: { jira?: JiraProjectConfig }): string | null {
  try {
    const named = project.jira?.site || loadConfigSync().config.trackerKeys?.jiraBaseUrl || jiraBindingsSnapshot().defaultSite;
    if (!named) return null;
    const url = new URL(named.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin + url.pathname.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

/** True when the site is Jira Cloud (`*.atlassian.net`). */
export function isCloudJiraSite(site: string): boolean {
  try {
    return new URL(site).hostname.toLowerCase().endsWith('.atlassian.net');
  } catch {
    return false;
  }
}

export interface JiraCredentialSources {
  /** The first site named by the project, Settings or the environment. */
  readonly site: string | undefined;
  readonly deployment: JiraProjectConfig['deployment'];
  readonly keys: { readonly token?: string; readonly email?: string };
  readonly bindings: JiraBindings;
}

/**
 * Choose how to reach one project's Jira (PAN-6924 WI-5). The factory and `resolveJiraCredentials`
 * both use it, so the dashboard, the CLI and the doctor always agree.
 *
 * A project with no site anywhere uses the connected default site. An explicit `datacenter`
 * deployment always uses the token. Otherwise the site's own binding decides: a selected one gives
 * the grant, a disconnected one throws, and a site without one keeps the token path. Nothing here
 * looks at another site's binding, so one site never borrows another's access. Returns null when the
 * site or the token is missing.
 */
export function selectJiraCredentials({ site: named, deployment, keys, bindings }: JiraCredentialSources): JiraCredentials | null {
  const site = named || bindings.defaultSite;
  if (!site) return null;
  if (deployment !== 'datacenter') {
    const origin = canonicalJiraSite(site);
    const binding = origin === null ? undefined : bindings.sites[origin];
    if (binding?.state === 'selected') return { kind: 'oauth', site, cloudId: binding.cloudId, workspaceId: binding.workspaceId };
    if (binding?.state === 'disconnected') throw jiraDisconnectedError(site);
  }
  if (!keys.token) return null;
  return { token: keys.token, site, ...(keys.email ? { email: keys.email } : {}) };
}

/**
 * Resolve the Jira credentials for one project (D-15).
 *
 * The token and email come from Settings (`tracker_keys.jira*`), which
 * `load.ts` fills from `JIRA_API_TOKEN` / `JIRA_EMAIL` / `JIRA_BASE_URL`. The
 * site is the project's `jira.site`, else the Settings site URL, else the
 * connected default site. Returns null when the token or site is missing, or
 * when a Cloud token has no email; throws `TrackerAuthError` for a site that
 * was disconnected.
 */
export async function resolveJiraCredentials(project: { jira?: JiraProjectConfig }): Promise<JiraCredentials | null> {
  const { config } = await loadConfigNoMigration();
  const credentials = selectJiraCredentials({
    site: project.jira?.site || config.trackerKeys?.jiraBaseUrl,
    deployment: project.jira?.deployment,
    keys: { token: config.trackerKeys?.jira, email: config.trackerKeys?.jiraEmail },
    bindings: jiraBindingsSnapshot(),
  });
  if (credentials !== null && credentials.kind !== 'oauth' && !credentials.email && isCloudJiraSite(credentials.site)) return null;
  return credentials;
}
