/**
 * `pan integrations` (PAN-6528 WI-10, FR-7): manage Overdeck's Linear and Slack app installs and
 * who may ask it for work, through the running dashboard's `/api/anywhere/integrations` routes, the same routes
 * Settings → Anywhere → Integrations calls.
 *
 * `list` always asks overdeck.ai again (`?fresh=1`, D-3), because the Worker does not broadcast
 * allowlist edits. `install` prints the single-use install link; that link appears only in this
 * command's output, never in an error or a log (NFR-1).
 *
 * WI-11: `allow`, `disallow` and `uninstall` resolve the install from a fresh list (D-14) and the
 * user from the member list or the allowlist (D-15); `uninstall` needs `--yes` (D-13).
 *
 * PAN-6603: `--provider` is `linear` (the default of `install`) or `slack`. The other verbs find the
 * install by themselves among both kinds, and never guess between two that share a name (D-11).
 * Starting a Slack install also turns on Slack requests on this machine; the route does that.
 *
 * `list` also shows Jira sign-ins (PAN-6924), which are managed under Settings → Tracker Keys.
 */
import type { Command } from 'commander';

import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';

export const INTEGRATIONS_NOT_RUNNING = 'Dashboard is not running. Start it with pan up.';
const DOCS_PAGE = 'configuration/linear-agent.mdx';
const SLACK_DOCS_PAGE = 'configuration/slack.mdx';
const RECENT_REQUESTS_PRINTED = 10;

type Method = 'GET' | 'POST' | 'DELETE';

/** The providers whose app this command installs. */
type AppProvider = 'linear' | 'slack';
const PROVIDER_NAMES: Readonly<Record<AppProvider, string>> = { linear: 'Linear', slack: 'Slack' };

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
  readonly delegation: { readonly linear: boolean; readonly slack?: boolean };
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

function appOf(install: InstallRow): AppProvider {
  return install.provider === 'slack' ? 'slack' : 'linear';
}

function installLines(install: InstallRow, showProvider: boolean): string[] {
  if (install.provider === 'jira') return jiraLines(install);
  const app = appOf(install);
  const command = app === 'slack' ? 'pan integrations install --provider slack' : 'pan integrations install';
  const status = install.status === 'active' ? 'Active' : `Needs reconnect (run ${command} on the machine that should receive events)`;
  const allowed = install.allowlist.length === 0 ? 'nobody else' : install.allowlist.map((user) => `${user.name} (${user.id})`).join(', ');
  return [
    `${showProvider ? `${PROVIDER_NAMES[app]} · ` : ''}${install.workspaceName} (${install.workspaceId}) · ${status} · ${targetText(install)}`,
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

/** The same lines, by the same rule, as Settings → Anywhere → Integrations. */
function delegationLines(view: IntegrationsView): string[] {
  const installs = view.installs ?? [];
  const slack = installs.filter((install) => install.provider === 'slack');
  const lines: string[] = [];
  if (slack.length === 0 || installs.some((install) => install.provider === 'linear')) {
    lines.push(
      view.delegation.linear
        ? 'Delegation is on on this machine.'
        : 'Delegation is off on this machine. Set integrations.linear.delegation: true in ~/.overdeck/config.yaml to run delegated issues.',
    );
  }
  if (slack.some((install) => install.target.thisMachine)) {
    lines.push(
      view.delegation.slack
        ? 'Slack requests run on this machine.'
        : 'Slack requests are off on this machine: they are recorded and nothing runs. Install Slack again from this machine, or set integrations.slack.delegation: true in ~/.overdeck/config.yaml.',
    );
  }
  return lines;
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
    if (!view.installs.some((install) => install.provider !== 'jira')) {
      lines.push('No Linear installation. Run pan integrations install.', 'For Slack: pan integrations install --provider slack.');
    }
    const showProvider = view.installs.some((install) => install.provider === 'slack');
    for (const install of view.installs) lines.push(...installLines(install, showProvider), '');
  }
  lines.push(...delegationLines(view), ...requestLines(view));
  deps.stdout(lines.join('\n'));
  if (view.installs === null) {
    deps.stderr(view.installsError?.message ?? 'The installs could not be read.');
    return 1;
  }
  return 0;
}

/** The `--provider` value, undefined when it is absent; an unknown one is printed and answers null. */
function providerOption(value: string | undefined, deps: IntegrationsDeps): AppProvider | undefined | null {
  if (value === undefined || value === 'linear' || value === 'slack') return value;
  deps.stderr(`Unknown provider ${value}. Use linear or slack.`);
  return null;
}

export async function runIntegrationsInstall(options: { provider?: string; json?: boolean }, deps: IntegrationsDeps = defaultDeps()): Promise<number> {
  const provider = providerOption(options.provider ?? 'linear', deps);
  if (!provider) return 1;
  const json = await callIntegrations(deps, 'POST', '/api/anywhere/integrations/install', { provider });
  if (json === null) return 1;
  if (options.json) {
    deps.stdout(JSON.stringify(json, null, 2));
    return 0;
  }
  const { url, expiresAt } = json as { url: string; expiresAt: number };
  deps.stdout(`Open this link in a browser to install Overdeck in ${PROVIDER_NAMES[provider]}. It works once and expires at ${clockTime(expiresAt)}:\n${url}`);
  if (provider === 'slack') deps.stdout('This also turned on Slack requests on this machine: people on the allowlist can start agents here.');
  return 0;
}

const USER_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

function installPath(install: InstallRow): string {
  return `/api/anywhere/integrations/${encodeURIComponent(install.provider)}/${encodeURIComponent(install.workspaceId)}`;
}

/** Each install on its own line; with a Slack one among them, its provider comes first. */
function installList(installs: readonly InstallRow[]): string {
  const showProvider = installs.some((install) => install.provider === 'slack');
  return installs
    .map((install) => `  ${showProvider ? `${PROVIDER_NAMES[appOf(install)]} · ` : ''}${install.workspaceName} (${install.workspaceId})`)
    .join('\n');
}

interface InstallChoice {
  readonly workspace?: string;
  readonly provider?: string;
}

/**
 * D-14: the install a verb acts on, from a fresh list of the Linear and Slack ones, or of one kind
 * with `--provider`. `--workspace` matches the workspace id exactly, then the name exactly; without it
 * the account's only install is used. A name that a Slack install shares with another is never guessed
 * (PAN-6603 D-11). Anything else prints why (and the installs) and answers null.
 */
async function resolveInstall(deps: IntegrationsDeps, { workspace, provider: named }: InstallChoice): Promise<InstallRow | null> {
  const provider = providerOption(named, deps);
  if (provider === null) return null;
  const json = await callIntegrations(deps, 'GET', '/api/anywhere/integrations?fresh=1');
  if (json === null) return null;
  const view = json as IntegrationsView;
  if (view.installs === null) {
    deps.stderr(view.installsError?.message ?? 'The installs could not be read.');
    return null;
  }
  const installs = view.installs.filter((install) => (provider === undefined ? install.provider === 'linear' || install.provider === 'slack' : install.provider === provider));
  if (installs.length === 0) {
    deps.stderr(provider === 'slack' ? 'No Slack installation. Run pan integrations install --provider slack.' : 'No Linear installation. Run pan integrations install.');
    return null;
  }
  const bothKinds = provider === undefined && installs.some((install) => install.provider === 'slack');
  const kind = bothKinds ? 'Linear or Slack' : PROVIDER_NAMES[provider ?? 'linear'];
  const several = (list: readonly InstallRow[]) => {
    const how = bothKinds ? '--workspace <id-or-name> or --provider <linear or slack>' : '--workspace <id-or-name>';
    deps.stderr(`Several ${kind} installations; pick one with ${how}:\n${installList(list)}`);
    return null;
  };
  if (workspace === undefined) return installs.length === 1 ? installs[0]! : several(installs);
  const byId = installs.find((install) => install.workspaceId === workspace);
  if (byId) return byId;
  const byName = installs.filter((install) => install.workspaceName === workspace);
  if (byName.length > 1 && byName.some((install) => install.provider === 'slack')) return several(byName);
  if (byName[0]) return byName[0];
  deps.stderr(`No ${kind} installation matches ${workspace}. The installations are:\n${installList(installs)}`);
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
  options: InstallChoice & { name?: string; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  const provider = providerOption(options.provider, deps);
  if (provider === null) return 1;
  if (options.name !== undefined && !USER_ID_RE.test(user)) {
    deps.stderr(`With --name, pass the ${PROVIDER_NAMES[provider ?? 'linear']} user id (letters, digits, _ and -, at most 64).`);
    return 1;
  }
  const install = await resolveInstall(deps, options);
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
      deps.stderr(answer.status === 409 ? `${message}\nPass the ${PROVIDER_NAMES[appOf(install)]} user id with --name <display name> to add without the member list.` : message);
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
  options: InstallChoice & { json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  const install = await resolveInstall(deps, options);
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
  options: InstallChoice & { yes?: boolean; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  const provider = providerOption(options.provider, deps);
  if (provider === null) return 1;
  if (!options.yes) {
    deps.stderr(`Uninstall revokes Overdeck's ${PROVIDER_NAMES[provider ?? 'linear']} access and deletes the installation, its allowlist and held events. Run again with --yes.`);
    return 1;
  }
  const install = await resolveInstall(deps, options);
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
    .description(`Manage the Linear and Slack app installs and who may ask for work (see ${DOCS_PAGE} and ${SLACK_DOCS_PAGE})`);
  integrations
    .command('list')
    .description("List installs, their allowlists and this machine's recent requests")
    .option('--json', 'Print the dashboard answer as JSON')
    .action((options: { json?: boolean }) => exitWith(runIntegrationsList(options)));
  integrations
    .command('install')
    .description('Print a link that installs (or reconnects) Overdeck in a Linear or Slack workspace')
    .option('--provider <linear|slack>', 'The app to install (default: linear); slack also turns on Slack requests on this machine')
    .option('--json', 'Print { url, expiresAt } as JSON')
    .action((options: { provider?: string; json?: boolean }) => exitWith(runIntegrationsInstall(options)));
  integrations
    .command('allow <user>')
    .description('Let a Linear or Slack user ask Overdeck for work: a user id, or an exact name from the member list')
    .option('--workspace <id-or-name>', 'The installation (needed when the account has several)')
    .option('--provider <linear|slack>', 'Look only at Linear or only at Slack installations')
    .option('--name <display-name>', 'Treat <user> as a Linear or Slack user id with this name; skips the member list')
    .option('--json', "Print the account's installs as JSON")
    .action((user: string, options: { workspace?: string; provider?: string; name?: string; json?: boolean }) => exitWith(runIntegrationsAllow(user, options)));
  integrations
    .command('disallow <user>')
    .description('Remove a Linear or Slack user (id or exact name) from the allowlist; the installer cannot be removed')
    .option('--workspace <id-or-name>', 'The installation (needed when the account has several)')
    .option('--provider <linear|slack>', 'Look only at Linear or only at Slack installations')
    .option('--json', "Print the account's installs as JSON")
    .action((user: string, options: { workspace?: string; provider?: string; json?: boolean }) => exitWith(runIntegrationsDisallow(user, options)));
  integrations
    .command('uninstall')
    .description("Revoke Overdeck's Linear or Slack access and delete the installation, its allowlist and held events")
    .option('--workspace <id-or-name>', 'The installation (needed when the account has several)')
    .option('--provider <linear|slack>', 'Look only at Linear or only at Slack installations')
    .option('--yes', 'Confirm the uninstall')
    .option('--json', "Print the account's remaining installs as JSON")
    .action((options: { workspace?: string; provider?: string; yes?: boolean; json?: boolean }) => exitWith(runIntegrationsUninstall(options)));
}
