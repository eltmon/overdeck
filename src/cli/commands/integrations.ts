/**
 * `pan integrations` (PAN-6528 WI-10, FR-7): manage Overdeck's Linear app installs and who may
 * delegate, through the running dashboard's `/api/anywhere/integrations` routes, the same routes
 * Settings → Anywhere → Integrations calls.
 *
 * `list` always asks overdeck.ai again (`?fresh=1`, D-3), because the Worker does not broadcast
 * allowlist edits. `install` prints the single-use install link; that link appears only in this
 * command's output, never in an error or a log (NFR-1).
 *
 * WI-11: `allow`, `disallow` and `uninstall` resolve the install from a fresh list (D-14) and the
 * user from the member list or the allowlist (D-15); `uninstall` needs `--yes` (D-13).
 *
 * `list` also shows Jira sign-ins (PAN-6924), which are managed under Settings → Tracker Keys.
 */
import type { Command } from 'commander';

import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';

export const INTEGRATIONS_NOT_RUNNING = 'Dashboard is not running. Start it with pan up.';
const DOCS_PAGE = 'configuration/linear-agent.mdx';
const RECENT_REQUESTS_PRINTED = 10;

type Method = 'GET' | 'POST' | 'DELETE';

export interface IntegrationsDeps {
  call: (method: Method, path: string, body?: unknown) => Promise<{ status: number; json: unknown }>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  now: () => number;
}

const defaultDeps = (): IntegrationsDeps => ({
  call: async (method, path, body) => {
    const response = await callDashboard(path, { method, ...(body === undefined ? {} : { body }) });
    if (!response.ok) return { status: response.status, json: { error: await errorText(response) } };
    return { status: response.status, json: await response.json().catch(() => null) };
  },
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  now: () => Date.now(),
});

interface User {
  readonly id: string;
  readonly name: string;
}

/** `IntegrationInstallRow` of `src/dashboard/server/routes/anywhere-integrations.ts`. */
export interface InstallRow {
  readonly provider: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly environmentId: string;
  readonly status: 'active' | 'reconnect';
  readonly installedAt: number;
  readonly installer: User;
  readonly allowlist: readonly User[];
  readonly target: { readonly thisMachine: boolean; readonly label: string | null };
  /** PAN-6978: who a Jira sign-in of this machine belongs to, as Jira says now. Absent when not known. */
  readonly jiraPerson?: string;
}

interface RequestRow {
  readonly at: number;
  /** The provider that sent the request (`RecordedRequest.provider`); jira gets its own text (PAN-6508). */
  readonly provider: string;
  readonly action: string;
  readonly disposition: 'run' | 'dashboard';
  readonly actorId: string;
  readonly subject: { readonly ref: string } | null;
}

export interface IntegrationsView {
  readonly installs: readonly InstallRow[] | null;
  readonly installsError: { readonly code: string; readonly message: string } | null;
  readonly requests: readonly RequestRow[];
  readonly delegation: { readonly linear: boolean };
}

/** "Thu 4:12 PM" in the local time zone (as `pan notifications`). */
function clockTime(ms: number): string {
  const date = new Date(ms);
  const day = date.toLocaleDateString('en-US', { weekday: 'short' });
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${day} ${time}`;
}

/**
 * One dashboard call. A refusal or an unreachable dashboard is printed to stderr and answers null,
 * so each verb returns exit code 1.
 */
export async function callIntegrations(deps: IntegrationsDeps, method: Method, path: string, body?: unknown): Promise<unknown | null> {
  let answer: { status: number; json: unknown };
  try {
    answer = await deps.call(method, path, body);
  } catch (error) {
    deps.stderr(isDashboardUnreachable(error) ? INTEGRATIONS_NOT_RUNNING : (error as Error).message);
    return null;
  }
  if (answer.status < 200 || answer.status >= 300) {
    deps.stderr(String((answer.json as { error?: unknown } | null)?.error ?? `HTTP ${answer.status}`));
    return null;
  }
  return answer.json;
}

function targetText(install: InstallRow): string {
  return install.target.thisMachine ? 'events go to this machine' : `events go to ${install.target.label ?? 'another machine'}`;
}

/** One person's Jira sign-in: it has no events and no allowlist, and this command cannot change it. */
function jiraLines(install: InstallRow): string[] {
  const status = install.status === 'active' ? 'Active' : 'Needs reconnect';
  const machine = install.target.thisMachine ? 'this machine' : (install.target.label ?? 'another machine');
  const signIn = install.jiraPerson === undefined ? `Jira sign-in on ${machine}` : `Jira sign-in of ${install.jiraPerson} on ${machine}`;
  return [`${install.workspaceName} · ${status} · ${signIn}`, '  Manage it under Settings → Tracker Keys on that machine.'];
}

function installLines(install: InstallRow): string[] {
  if (install.provider === 'jira') return jiraLines(install);
  const status = install.status === 'active' ? 'Active' : 'Needs reconnect (run pan integrations install on the machine that should receive events)';
  const allowed = install.allowlist.length === 0 ? 'nobody else' : install.allowlist.map((user) => `${user.name} (${user.id})`).join(', ');
  return [
    `${install.workspaceName} (${install.workspaceId}) · ${status} · ${targetText(install)}`,
    `  Installer: ${install.installer.name} (${install.installer.id}), always allowed`,
    `  Allowed (${install.allowlist.length} of 200): ${allowed}`,
  ];
}

function requestLines(view: IntegrationsView): string[] {
  const names = new Map<string, string>();
  for (const install of view.installs ?? []) {
    names.set(install.installer.id, install.installer.name);
    for (const user of install.allowlist) names.set(user.id, user.name);
  }
  const recent = view.requests.slice(0, RECENT_REQUESTS_PRINTED);
  if (recent.length === 0) return ['Recent requests: none recorded.'];
  return [
    'Recent requests:',
    ...recent.map((request) => {
      const subject = request.subject ? ` ${request.subject.ref}` : '';
      // PAN-6508 D-7: a recorded Jira request was not allowed or not supported.
      const outcome =
        request.provider === 'jira'
          ? 'recorded; nothing ran. Open the issue in the dashboard'
          : request.disposition === 'dashboard'
            ? 'recorded; delegation is off, so nothing ran'
            : 'recorded; no handler ran it';
      return `  ${clockTime(request.at)} ${request.action}${subject} by ${names.get(request.actorId) ?? request.actorId}: ${outcome}`;
    }),
  ];
}

function delegationLine(view: IntegrationsView): string {
  return view.delegation.linear
    ? 'Delegation is on on this machine.'
    : 'Delegation is off on this machine. Set integrations.linear.delegation: true in ~/.overdeck/config.yaml to run delegated issues.';
}

export async function runIntegrationsList(options: { json?: boolean }, deps: IntegrationsDeps = defaultDeps()): Promise<number> {
  const json = await callIntegrations(deps, 'GET', '/api/anywhere/integrations?fresh=1');
  if (json === null) return 1;
  if (options.json) {
    deps.stdout(JSON.stringify(json, null, 2));
    return 0;
  }
  const view = json as IntegrationsView;
  const lines: string[] = [];
  if (view.installs !== null) {
    if (!view.installs.some((install) => install.provider !== 'jira')) lines.push('No Linear installation. Run pan integrations install.');
    for (const install of view.installs) lines.push(...installLines(install), '');
  }
  lines.push(delegationLine(view), ...requestLines(view));
  deps.stdout(lines.join('\n'));
  if (view.installs === null) {
    deps.stderr(view.installsError?.message ?? 'The installs could not be read.');
    return 1;
  }
  return 0;
}

export async function runIntegrationsInstall(options: { json?: boolean }, deps: IntegrationsDeps = defaultDeps()): Promise<number> {
  const json = await callIntegrations(deps, 'POST', '/api/anywhere/integrations/install', { provider: 'linear' });
  if (json === null) return 1;
  if (options.json) {
    deps.stdout(JSON.stringify(json, null, 2));
    return 0;
  }
  const { url, expiresAt } = json as { url: string; expiresAt: number };
  deps.stdout(`Open this link in a browser to install Overdeck in Linear. It works once and expires at ${clockTime(expiresAt)}:\n${url}`);
  return 0;
}

const USER_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const MEMBERS_HINT = 'Pass the Linear user id with --name <display name> to add without the member list.';

function installPath(install: InstallRow): string {
  return `/api/anywhere/integrations/${encodeURIComponent(install.provider)}/${encodeURIComponent(install.workspaceId)}`;
}

function installList(installs: readonly InstallRow[]): string {
  return installs.map((install) => `  ${install.workspaceName} (${install.workspaceId})`).join('\n');
}

/**
 * D-14: the Linear install a verb acts on, from a fresh list. `--workspace` matches the workspace id
 * exactly, then the name exactly; without it the account's only Linear install is used. Anything
 * else prints why (and the installs) and answers null.
 */
async function resolveInstall(deps: IntegrationsDeps, workspace: string | undefined): Promise<InstallRow | null> {
  const json = await callIntegrations(deps, 'GET', '/api/anywhere/integrations?fresh=1');
  if (json === null) return null;
  const view = json as IntegrationsView;
  if (view.installs === null) {
    deps.stderr(view.installsError?.message ?? 'The installs could not be read.');
    return null;
  }
  const linear = view.installs.filter((install) => install.provider === 'linear');
  if (linear.length === 0) {
    deps.stderr('No Linear installation. Run pan integrations install.');
    return null;
  }
  if (workspace === undefined) {
    if (linear.length === 1) return linear[0]!;
    deps.stderr(`Several Linear installations; pick one with --workspace <id-or-name>:\n${installList(linear)}`);
    return null;
  }
  const match = linear.find((install) => install.workspaceId === workspace) ?? linear.find((install) => install.workspaceName === workspace);
  if (match) return match;
  deps.stderr(`No Linear installation matches ${workspace}. The installations are:\n${installList(linear)}`);
  return null;
}

/** D-15: one match on `id`, then `name`, then `displayName`; several matches print their ids. */
function pickOne<T extends User>(candidates: readonly T[], user: string, keys: readonly (keyof T)[], deps: IntegrationsDeps): T | null | 'ambiguous' {
  for (const key of keys) {
    const matches = candidates.filter((candidate) => candidate[key] === user);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      deps.stderr(`Several people match ${user}; pass one id:\n${matches.map((m) => `  ${m.name} (${m.id})`).join('\n')}`);
      return 'ambiguous';
    }
  }
  return null;
}

interface Member extends User {
  readonly displayName: string;
}

async function sendAllowlist(
  deps: IntegrationsDeps,
  install: InstallRow,
  edit: { add: readonly User[]; remove: readonly string[] },
  options: { json?: boolean },
  text: string,
): Promise<number> {
  const json = await callIntegrations(deps, 'POST', `${installPath(install)}/allowlist`, edit);
  if (json === null) return 1;
  deps.stdout(options.json ? JSON.stringify(json, null, 2) : text);
  return 0;
}

export async function runIntegrationsAllow(
  user: string,
  options: { workspace?: string; name?: string; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  if (options.name !== undefined && !USER_ID_RE.test(user)) {
    deps.stderr('With --name, pass the Linear user id (letters, digits, _ and -, at most 64).');
    return 1;
  }
  const install = await resolveInstall(deps, options.workspace);
  if (!install) return 1;
  let chosen: User;
  if (options.name !== undefined) {
    chosen = { id: user, name: options.name };
  } else {
    let answer: { status: number; json: unknown };
    try {
      answer = await deps.call('GET', `${installPath(install)}/members`);
    } catch (error) {
      deps.stderr(isDashboardUnreachable(error) ? INTEGRATIONS_NOT_RUNNING : (error as Error).message);
      return 1;
    }
    if (answer.status < 200 || answer.status >= 300) {
      const message = String((answer.json as { error?: unknown } | null)?.error ?? `HTTP ${answer.status}`);
      deps.stderr(answer.status === 409 ? `${message}\n${MEMBERS_HINT}` : message);
      return 1;
    }
    const members = ((answer.json as { members?: Member[] } | null)?.members ?? []) as readonly Member[];
    const match = pickOne(members, user, ['id', 'name', 'displayName'], deps);
    if (match === 'ambiguous') return 1;
    if (match === null) {
      deps.stderr(`No member of ${install.workspaceName} matches ${user}.`);
      return 1;
    }
    chosen = { id: match.id, name: match.name };
  }
  return sendAllowlist(deps, install, { add: [chosen], remove: [] }, options, `Allowed ${chosen.name} (${chosen.id}) in ${install.workspaceName}.`);
}

export async function runIntegrationsDisallow(
  user: string,
  options: { workspace?: string; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  const install = await resolveInstall(deps, options.workspace);
  if (!install) return 1;
  if (user === install.installer.id || user === install.installer.name) {
    deps.stderr('The installer is always allowed and cannot be removed.');
    return 1;
  }
  const match = pickOne(install.allowlist, user, ['id', 'name'], deps);
  if (match === 'ambiguous') return 1;
  if (match === null) {
    deps.stderr(`${user} is not on the allowlist of ${install.workspaceName}.`);
    return 1;
  }
  return sendAllowlist(deps, install, { add: [], remove: [match.id] }, options, `Removed ${match.name} (${match.id}) from ${install.workspaceName}.`);
}

export async function runIntegrationsUninstall(
  options: { workspace?: string; yes?: boolean; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  if (!options.yes) {
    deps.stderr("Uninstall revokes Overdeck's Linear access and deletes the installation, its allowlist and held events. Run again with --yes.");
    return 1;
  }
  const install = await resolveInstall(deps, options.workspace);
  if (!install) return 1;
  const json = await callIntegrations(deps, 'DELETE', installPath(install));
  if (json === null) return 1;
  deps.stdout(options.json ? JSON.stringify(json, null, 2) : `Uninstalled Overdeck from ${install.workspaceName}.`);
  return 0;
}

async function exitWith(code: Promise<number>): Promise<void> {
  const result = await code;
  const { exitCli } = await import('../exit.js');
  await exitCli(result);
}

export function registerIntegrationsCommands(program: Command): void {
  const integrations = program
    .command('integrations')
    .description(`Manage the Linear app installs and who may delegate (see ${DOCS_PAGE})`);
  integrations
    .command('list')
    .description("List installs, their allowlists and this machine's recent requests")
    .option('--json', 'Print the dashboard answer as JSON')
    .action((options: { json?: boolean }) => exitWith(runIntegrationsList(options)));
  integrations
    .command('install')
    .description('Print a link that installs (or reconnects) Overdeck in a Linear workspace')
    .option('--json', 'Print { url, expiresAt } as JSON')
    .action((options: { json?: boolean }) => exitWith(runIntegrationsInstall(options)));
  integrations
    .command('allow <user>')
    .description('Let a Linear user delegate to Overdeck: a Linear user id, or an exact name from the member list')
    .option('--workspace <id-or-name>', 'The Linear installation (needed when the account has several)')
    .option('--name <display-name>', 'Treat <user> as a Linear user id with this name; skips the member list')
    .option('--json', "Print the account's installs as JSON")
    .action((user: string, options: { workspace?: string; name?: string; json?: boolean }) => exitWith(runIntegrationsAllow(user, options)));
  integrations
    .command('disallow <user>')
    .description('Remove a Linear user (id or exact name) from the allowlist; the installer cannot be removed')
    .option('--workspace <id-or-name>', 'The Linear installation (needed when the account has several)')
    .option('--json', "Print the account's installs as JSON")
    .action((user: string, options: { workspace?: string; json?: boolean }) => exitWith(runIntegrationsDisallow(user, options)));
  integrations
    .command('uninstall')
    .description("Revoke Overdeck's Linear access and delete the installation, its allowlist and held events")
    .option('--workspace <id-or-name>', 'The Linear installation (needed when the account has several)')
    .option('--yes', 'Confirm the uninstall')
    .option('--json', "Print the account's remaining installs as JSON")
    .action((options: { workspace?: string; yes?: boolean; json?: boolean }) => exitWith(runIntegrationsUninstall(options)));
}
