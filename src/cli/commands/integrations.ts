/**
 * `pan integrations` (PAN-6528 WI-10, FR-7): manage Overdeck's Linear app installs and who may
 * delegate, through the running dashboard's `/api/anywhere/integrations` routes, the same routes
 * Settings → Anywhere → Integrations calls.
 *
 * `list` always asks overdeck.ai again (`?fresh=1`, D-3), because the Worker does not broadcast
 * allowlist edits. `install` prints the single-use install link; that link appears only in this
 * command's output, never in an error or a log (NFR-1).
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
}

interface RequestRow {
  readonly at: number;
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

function installLines(install: InstallRow): string[] {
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
      const outcome = request.disposition === 'dashboard' ? 'recorded; delegation is off, so nothing ran' : 'recorded; no handler ran it';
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
    if (view.installs.length === 0) lines.push('No Linear installation. Run pan integrations install.');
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
}
