/**
 * `pan integrations` (PAN-6528 WI-10, FR-7): manage Overdeck's Linear and Slack app installs, the
 * connected Google Chat accounts and who may ask it for work, through the running dashboard's `/api/anywhere/integrations` routes, the same routes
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
 * PAN-7720: a Google Chat connection (`--provider google-chat`) is one person's account, so its texts
 * say connect and disconnect, and connecting also turns on Google Chat requests here. `space-defaults`
 * shows and sets the default project of a space, on the machine that gets the connection's messages.
 *
 * PAN-7880: `connections`, `connect-conversation` and `disconnect-conversation` show, make and end the
 * connection between a channel or space and the conversation that answers there. `send-answer` lists the last
 * answers of the conversation behind a Google Chat space, or posts one of them again (PAN-7990).
 *
 * `list` also shows Jira sign-ins (PAN-6924), which are managed under Settings → Tracker Keys.
 */
import { howToAskText } from '@overdeck/contracts';
import type { Command } from 'commander';

import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';
import { formatAgo } from './machines.js';

export const INTEGRATIONS_NOT_RUNNING = 'Dashboard is not running. Start it with pan up.';
const DOCS_PAGE = 'configuration/linear-agent.mdx';
const SLACK_DOCS_PAGE = 'configuration/slack.mdx';
const GOOGLE_CHAT_DOCS_PAGE = 'configuration/google-chat.mdx';
const RECENT_REQUESTS_PRINTED = 10;

type Method = 'GET' | 'POST' | 'DELETE';

/** The providers this command installs or connects, in the order of its texts. */
const APP_PROVIDERS = ['linear', 'slack', 'google-chat'] as const;
type AppProvider = (typeof APP_PROVIDERS)[number];
const PROVIDER_NAMES: Readonly<Record<AppProvider, string>> = { linear: 'Linear', slack: 'Slack', 'google-chat': 'Google Chat' };
const INSTALL_COMMANDS: Readonly<Record<AppProvider, string>> = {
  linear: 'pan integrations install',
  slack: 'pan integrations install --provider slack',
  'google-chat': 'pan integrations install --provider google-chat',
};

const isAppProvider = (value: string): value is AppProvider => APP_PROVIDERS.some((provider) => provider === value);

/** "a", "a or b", "a, b or c". */
function anyOf(words: readonly string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
}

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
  /** PAN-7697: unix ms when overdeck.ai deletes an install that needs a new sign-in. Absent otherwise, and from an older directory. */
  readonly deletesAt?: number;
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
  readonly delegation: { readonly linear: boolean; readonly slack?: boolean; readonly googleChat?: boolean };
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

/** The line of an install that needs a new sign-in, as in Settings → Anywhere → Integrations; none without a day (PAN-7697). */
function deletionLines(install: InstallRow, what: string): string[] {
  if (install.status === 'active' || install.deletesAt === undefined) return [];
  const day = new Date(install.deletesAt).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  return [`  Reconnect by ${day}. After that, overdeck.ai deletes ${what}.`];
}

/** One person's Jira sign-in: it has no events and no allowlist, and this command cannot change it. */
function jiraLines(install: InstallRow): string[] {
  const status = install.status === 'active' ? 'Active' : 'Needs reconnect';
  const machine = install.target.thisMachine ? 'this machine' : (install.target.label ?? 'another machine');
  const signIn = install.jiraPerson === undefined ? `Jira sign-in on ${machine}` : `Jira sign-in of ${install.jiraPerson} on ${machine}`;
  return [
    `${install.workspaceName} · ${status} · ${signIn}`,
    ...deletionLines(install, 'this sign-in'),
    '  Manage it under Settings → Tracker Keys on that machine.',
  ];
}

function appOf(install: InstallRow): AppProvider {
  return isAppProvider(install.provider) ? install.provider : 'linear';
}

/** A list of Linear installs alone does not name the provider. */
function namesProvider(installs: readonly InstallRow[]): boolean {
  return installs.some((install) => install.provider === 'slack' || install.provider === 'google-chat');
}

/** Where a person is allowed: the workspace, or the connection of a person. */
function placeOf(install: InstallRow): string {
  return install.provider === 'google-chat' ? `the Google Chat connection of ${install.workspaceName}` : install.workspaceName;
}

function installLines(install: InstallRow, showProvider: boolean): string[] {
  if (install.provider === 'jira') return jiraLines(install);
  const app = appOf(install);
  const status = install.status === 'active' ? 'Active' : `Needs reconnect (run ${INSTALL_COMMANDS[app]} on the machine that should receive events)`;
  const allowed = install.allowlist.length === 0 ? 'nobody else' : install.allowlist.map((user) => `${user.name} (${user.id})`).join(', ');
  return [
    `${showProvider ? `${PROVIDER_NAMES[app]} · ` : ''}${install.workspaceName} (${install.workspaceId}) · ${status} · ${targetText(install)}`,
    ...deletionLines(install, 'this installation and its allowlist'),
    `  ${app === 'google-chat' ? 'Connected person' : 'Installer'}: ${install.installer.name} (${install.installer.id}), always allowed`,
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
  const runsHere = (provider: AppProvider) => installs.some((install) => install.provider === provider && install.target.thisMachine);
  const lines: string[] = [];
  if (!namesProvider(installs) || installs.some((install) => install.provider === 'linear')) {
    lines.push(
      view.delegation.linear
        ? 'Delegation is on on this machine.'
        : 'Delegation is off on this machine. Set integrations.linear.delegation: true in ~/.overdeck/config.yaml to run delegated issues.',
    );
  }
  if (runsHere('slack')) {
    lines.push(
      view.delegation.slack
        ? 'Slack requests run on this machine.'
        : 'Slack requests are off on this machine: they are recorded and nothing runs. Install Slack again from this machine, or set integrations.slack.delegation: true in ~/.overdeck/config.yaml.',
    );
  }
  if (runsHere('google-chat')) {
    lines.push(
      view.delegation.googleChat
        ? 'Google Chat requests run on this machine.'
        : 'Google Chat requests are off on this machine: they are recorded and nothing runs. Connect Google Chat again from this machine, or set integrations.google_chat.delegation: true in ~/.overdeck/config.yaml.',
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
      lines.push(
        `No Linear installation. Run ${INSTALL_COMMANDS.linear}.`,
        `For Slack: ${INSTALL_COMMANDS.slack}.`,
        `For Google Chat: ${INSTALL_COMMANDS['google-chat']}.`,
      );
    }
    const showProvider = namesProvider(view.installs);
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
function providerOption(value: string | undefined, deps: IntegrationsDeps, among: readonly AppProvider[] = APP_PROVIDERS): AppProvider | undefined | null {
  if (value === undefined || (isAppProvider(value) && among.includes(value))) return value;
  deps.stderr(`Unknown provider ${value}. Use ${anyOf(among)}.`);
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
  const purpose = provider === 'google-chat' ? 'connect Google Chat to Overdeck' : `install Overdeck in ${PROVIDER_NAMES[provider]}`;
  deps.stdout(`Open this link in a browser to ${purpose}. It works once and expires at ${clockTime(expiresAt)}:\n${url}`);
  if (provider !== 'linear') deps.stdout(`This also turned on ${PROVIDER_NAMES[provider]} requests on this machine: people on the allowlist can start agents here.`);
  return 0;
}

const USER_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

function installPath(install: InstallRow): string {
  return `/api/anywhere/integrations/${encodeURIComponent(install.provider)}/${encodeURIComponent(install.workspaceId)}`;
}

/** Each install on its own line; with a Slack or Google Chat one among them, its provider comes first. */
function installList(installs: readonly InstallRow[]): string {
  const showProvider = namesProvider(installs);
  return installs
    .map((install) => `  ${showProvider ? `${PROVIDER_NAMES[appOf(install)]} · ` : ''}${install.workspaceName} (${install.workspaceId})`)
    .join('\n');
}

interface InstallChoice {
  readonly workspace?: string;
  readonly provider?: string;
}

/**
 * D-14: the install a verb acts on, from a fresh list of the Linear, Slack and Google Chat ones, or of one kind
 * with `--provider`. `--workspace` matches the workspace id exactly, then the name exactly; without it
 * the account's only install is used. A name that a Slack or Google Chat install shares with another is never guessed
 * (PAN-6603 D-11). Anything else prints why (and the installs) and answers null. `among` leaves kinds out.
 */
async function resolveInstall(
  deps: IntegrationsDeps,
  { workspace, provider: named }: InstallChoice,
  among: readonly AppProvider[] = APP_PROVIDERS,
): Promise<InstallRow | null> {
  const provider = providerOption(named, deps, among);
  if (provider === null) return null;
  const json = await callIntegrations(deps, 'GET', '/api/anywhere/integrations?fresh=1');
  if (json === null) return null;
  const view = json as IntegrationsView;
  if (view.installs === null) {
    deps.stderr(view.installsError?.message ?? 'The installs could not be read.');
    return null;
  }
  const installs = view.installs.filter((install) => (provider === undefined ? among.some((kind) => kind === install.provider) : install.provider === provider));
  const noun = provider === 'google-chat' ? 'connection' : 'installation';
  if (installs.length === 0) {
    const missing = provider ?? among[0]!;
    deps.stderr(`No ${PROVIDER_NAMES[missing]} ${noun}. Run ${INSTALL_COMMANDS[missing]}.`);
    return null;
  }
  // Linear is named with the other kinds even when the account has none of its installs.
  const kinds = provider === undefined ? among.filter((kind) => kind === 'linear' || installs.some((install) => install.provider === kind)) : [provider];
  const kind = anyOf(kinds.map((one) => PROVIDER_NAMES[one]));
  const several = (list: readonly InstallRow[]) => {
    const how = kinds.length > 1 ? `--workspace <id-or-name> or --provider <${anyOf(kinds)}>` : '--workspace <id-or-name>';
    deps.stderr(`Several ${kind} ${noun}s; pick one with ${how}:\n${installList(list)}`);
    return null;
  };
  if (workspace === undefined) return installs.length === 1 ? installs[0]! : several(installs);
  const byId = installs.find((install) => install.workspaceId === workspace);
  if (byId) return byId;
  const byName = installs.filter((install) => install.workspaceName === workspace);
  if (byName.length > 1 && namesProvider(byName)) return several(byName);
  if (byName[0]) return byName[0];
  deps.stderr(`No ${kind} ${noun} matches ${workspace}. The ${noun}s are:\n${installList(installs)}`);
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

/** The text the owner posts so that the others know how to ask (PAN-8019 FR-2), after a line of success. */
function postForOthers(provider: 'slack' | 'google-chat'): string {
  return `\nPost this for the others:\n${howToAskText(provider)}`;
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
      deps.stderr(
        install.provider === 'google-chat'
          ? `Nobody in the spaces of this connection matches ${user}. Mention Overdeck in a space with them first.`
          : `No member of ${install.workspaceName} matches ${user}.`,
      );
      return 1;
    }
    chosen = { id: match.id, name: match.name };
  }
  const app = appOf(install);
  const offer = app === 'linear' ? '' : postForOthers(app);
  return sendAllowlist(deps, install, { add: [chosen], remove: [] }, options, `Allowed ${chosen.name} (${chosen.id}) in ${placeOf(install)}.${offer}`);
}

export async function runIntegrationsDisallow(
  user: string,
  options: InstallChoice & { json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  const install = await resolveInstall(deps, options);
  if (!install) return 1;
  if (user === install.installer.id || user === install.installer.name) {
    deps.stderr(`The ${install.provider === 'google-chat' ? 'connected person' : 'installer'} is always allowed and cannot be removed.`);
    return 1;
  }
  const match = pickOne(install.allowlist, user, ['id', 'name'], deps);
  if (match === 'ambiguous') return 1;
  if (match === null) {
    deps.stderr(`${user} is not on the allowlist of ${placeOf(install)}.`);
    return 1;
  }
  return sendAllowlist(deps, install, { add: [], remove: [match.id] }, options, `Removed ${match.name} (${match.id}) from ${placeOf(install)}.`);
}

export async function runIntegrationsUninstall(
  options: InstallChoice & { yes?: boolean; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  const provider = providerOption(options.provider, deps);
  if (provider === null) return 1;
  if (!options.yes) {
    deps.stderr(
      provider === 'google-chat'
        ? 'This disconnects Google Chat and deletes the connection, its allowlist, its list of spaces and held messages. Run again with --yes.'
        : `Uninstall revokes Overdeck's ${PROVIDER_NAMES[provider ?? 'linear']} access and deletes the installation, its allowlist and held events. Run again with --yes.`,
    );
    return 1;
  }
  const install = await resolveInstall(deps, options);
  if (!install) return 1;
  const json = await callIntegrations(deps, 'DELETE', installPath(install));
  if (json === null) return 1;
  const done = install.provider === 'google-chat' ? `Disconnected Google Chat for ${install.workspaceName}.` : `Uninstalled Overdeck from ${install.workspaceName}.`;
  deps.stdout(options.json ? JSON.stringify(json, null, 2) : done);
  return 0;
}

/** `GoogleChatSpacesResponse` of `src/dashboard/server/routes/anywhere-integrations.ts`. */
interface SpacesView {
  readonly spaces: ReadonlyArray<{ readonly id: string; readonly name: string | null }>;
  readonly truncated: boolean;
  readonly spaceProjects: Readonly<Record<string, string>>;
}

interface SpaceLine {
  readonly id: string;
  readonly name: string | null;
  readonly text: string;
}

/** The listed spaces, then the stored ids that match none of them; the texts are those of Settings. */
function spaceLines({ spaces, spaceProjects }: SpacesView): SpaceLine[] {
  const listed = new Set(spaces.map((space) => space.id));
  const unlisted = Object.keys(spaceProjects).filter((id) => !listed.has(id)).sort();
  return [
    ...spaces.map(({ id, name }) => ({ id, name, text: `${name ?? 'Space without a name'} (${id})` })),
    ...unlisted.map((id) => ({ id, name: null, text: `${id} (a direct message, a space Overdeck has left, or one of another connection)` })),
  ];
}

/** By id, then by exact name; no match or several are printed and answer null. */
function pickSpace(lines: readonly SpaceLine[], wanted: string, deps: IntegrationsDeps): SpaceLine | null {
  const byId = lines.find((line) => line.id === wanted);
  if (byId) return byId;
  const byName = lines.filter((line) => line.name === wanted);
  if (byName.length === 1) return byName[0]!;
  const list = (some: readonly SpaceLine[]) => some.map((line) => `  ${line.text}`).join('\n');
  deps.stderr(
    byName.length > 1
      ? `Several spaces are named ${wanted}; pass one id:\n${list(byName)}`
      : lines.length === 0 ? NO_SPACES : `No space matches ${wanted}. The spaces are:\n${list(lines)}`,
  );
  return null;
}

const NO_SPACES = 'Overdeck knows no space yet. Add Overdeck to a Google Chat space and mention it there, then run this again.';

/** PAN-7720: shows each space's default project, or sets or clears the one of `space`. */
export async function runIntegrationsSpaceDefaults(
  space: string | undefined,
  project: string | undefined,
  options: { workspace?: string; clear?: boolean; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  if (options.clear && (space === undefined || project !== undefined)) {
    deps.stderr('Pass --clear with a space and without a project key.');
    return 1;
  }
  if (space !== undefined && project === undefined && !options.clear) {
    deps.stderr('Name a project key, or pass --clear.');
    return 1;
  }
  const install = await resolveInstall(deps, { workspace: options.workspace, provider: 'google-chat' });
  if (!install) return 1;
  const path = `${installPath(install)}/spaces`;
  const view = (await callIntegrations(deps, 'GET', path)) as SpacesView | null;
  if (view === null) return 1;
  const lines = spaceLines(view);
  if (space === undefined) {
    const texts = lines.map(({ id, text }) => `${text}: ${view.spaceProjects[id] ?? 'asks in the thread'}`);
    if (view.truncated) texts.push('Showing only some of the spaces.');
    deps.stdout(options.json ? JSON.stringify(view, null, 2) : texts.join('\n') || NO_SPACES);
    return 0;
  }
  const chosen = pickSpace(lines, space, deps);
  if (chosen === null) return 1;
  const json = await callIntegrations(deps, 'POST', path, { spaceId: chosen.id, projectKey: project ?? null });
  if (json === null) return 1;
  const name = chosen.name ?? chosen.id;
  const done = project === undefined ? `Overdeck now asks in the thread in ${name}.` : `Requests in ${name} now go to ${project}.`;
  deps.stdout(options.json ? JSON.stringify(json, null, 2) : done);
  return 0;
}

/** The apps whose rooms a conversation can answer in. */
const CHAT_PROVIDERS = ['slack', 'google-chat'] as const;
const CHAT_TIES_PATH = '/api/anywhere/chat-ties';

/** `ChatTieRow` of `src/dashboard/server/routes/chat-ties.ts`. */
interface ChatTie {
  readonly id: string;
  readonly provider: (typeof CHAT_PROVIDERS)[number];
  readonly place: string;
  readonly placeLabel: string;
  readonly conversation: { readonly id: number; readonly title: string } | null;
  readonly state: 'ok' | 'archived' | 'stopped' | 'gone';
  readonly waiting: number;
  /** Oldest first. Absent: the dashboard is older. */
  readonly queue?: ReadonlyArray<{ readonly at: string }>;
}

interface ChatPlace {
  readonly id: string;
  readonly label: string;
}

/** The channels or spaces that Settings lists for the installation. */
async function chatPlaces(deps: IntegrationsDeps, install: InstallRow): Promise<{ readonly places: readonly ChatPlace[]; readonly truncated: boolean } | null> {
  if (install.provider === 'google-chat') {
    const view = (await callIntegrations(deps, 'GET', `${installPath(install)}/spaces`)) as SpacesView | null;
    return view && { places: view.spaces.map(({ id, name }) => ({ id, label: name ?? 'Space without a name' })), truncated: view.truncated };
  }
  const view = (await callIntegrations(deps, 'GET', `${installPath(install)}/channels`)) as { readonly channels: readonly User[]; readonly truncated: boolean } | null;
  return view && { places: view.channels.map(({ id, name }) => ({ id, label: `#${name}` })), truncated: view.truncated };
}

/** By id, then by exact name; a channel's # may be left out, because a shell reads it as a comment. */
function placesMatching<T extends ChatPlace>(places: readonly T[], wanted: string): readonly T[] {
  const byId = places.filter(({ id }) => id === wanted);
  return byId.length > 0 ? byId : places.filter(({ label }) => label === wanted || label === `#${wanted}`);
}

const chatPlaceList = (places: readonly ChatPlace[]): string => places.map(({ id, label }) => `  ${label} (${id})`).join('\n');

export async function runIntegrationsConnectConversation(
  place: string,
  conversation: string,
  options: InstallChoice & { replace?: boolean; json?: boolean },
  deps: IntegrationsDeps = defaultDeps(),
): Promise<number> {
  const install = await resolveInstall(deps, options, CHAT_PROVIDERS);
  if (!install) return 1;
  const listed = await chatPlaces(deps, install);
  if (listed === null) return 1;
  const room = install.provider === 'google-chat' ? 'space' : 'channel';
  const matches = placesMatching(listed.places, place);
  if (matches.length !== 1) {
    const some = listed.truncated ? ` Only some of the ${room}s are listed.` : '';
    deps.stderr(
      matches.length > 1
        ? `Several ${room}s are named ${place}; pass one id:\n${chatPlaceList(matches)}`
        : listed.places.length === 0
          ? `Overdeck is in no ${room} yet. Add it to one, then run this again.`
          : `No ${room} matches ${place}.${some} The ${room}s are:\n${chatPlaceList(listed.places)}`,
    );
    return 1;
  }
  const { id, label } = matches[0]!;
  const json = await callIntegrations(deps, 'POST', CHAT_TIES_PATH, {
    provider: install.provider,
    installationId: install.workspaceId,
    place: id,
    placeLabel: label,
    conversation,
    replace: options.replace === true,
  });
  if (json === null) return 1;
  const { tie } = json as { readonly tie: ChatTie };
  const offer = postForOthers(install.provider === 'google-chat' ? 'google-chat' : 'slack');
  deps.stdout(options.json ? JSON.stringify(json, null, 2) : `${label} now answers from "${tie.conversation?.title ?? conversation}". Everyone there can read the answers.${offer}`);
  return 0;
}

function connectionLine({ provider, place, placeLabel, conversation, state, waiting, queue }: ChatTie, now: number): string {
  const answers =
    conversation === null
      ? 'its conversation is archived or gone, connect another one'
      : `answers from "${conversation.title}" (conv/${conversation.id})${state === 'stopped' ? ', which the operator stopped' : ''}`;
  const oldest = queue?.[0];
  const came = oldest === undefined ? '' : `, ${waiting === 1 ? 'it' : 'the oldest'} came ${formatAgo(oldest.at, now)}`;
  const waits = waiting === 0 ? '' : ` · ${waiting} ${waiting === 1 ? 'message waits' : 'messages wait'}${came}`;
  return `${PROVIDER_NAMES[provider]} · ${placeLabel} (${place}): ${answers}${waits}`;
}

async function chatTies(deps: IntegrationsDeps): Promise<readonly ChatTie[] | null> {
  const json = (await callIntegrations(deps, 'GET', CHAT_TIES_PATH)) as { readonly ties: readonly ChatTie[] } | null;
  return json && json.ties;
}

export async function runIntegrationsConnections(options: { json?: boolean }, deps: IntegrationsDeps = defaultDeps()): Promise<number> {
  const ties = await chatTies(deps);
  if (ties === null) return 1;
  deps.stdout(options.json ? JSON.stringify({ ties }, null, 2) : ties.map((tie) => connectionLine(tie, deps.now())).join('\n') || 'No channel or space is connected to a conversation.');
  return 0;
}

/** The connection of a place, by its own id or the place's id or exact name; null after it said why there is none. */
async function connectionAt(deps: IntegrationsDeps, place: string): Promise<ChatTie | null> {
  const ties = await chatTies(deps);
  if (ties === null) return null;
  const byTie = ties.filter(({ id }) => id === place);
  const matches = byTie.length > 0 ? byTie : placesMatching(ties.map((tie) => ({ id: tie.place, label: tie.placeLabel, tie })), place).map(({ tie }) => tie);
  if (matches.length !== 1) {
    deps.stderr(
      matches.length > 1
        ? `Several connected places match ${place}; pass the id at the start of one line:\n${matches.map((tie) => `  ${tie.id}  ${connectionLine(tie, deps.now())}`).join('\n')}`
        : `${place} is not connected to a conversation.${ties.length === 0 ? '' : ` Connected are:\n${ties.map((tie) => `  ${connectionLine(tie, deps.now())}`).join('\n')}`}`,
    );
    return null;
  }
  return matches[0]!;
}

export async function runIntegrationsDisconnectConversation(place: string, options: { json?: boolean }, deps: IntegrationsDeps = defaultDeps()): Promise<number> {
  const tie = await connectionAt(deps, place);
  if (tie === null) return 1;
  const { id, placeLabel } = tie;
  const json = await callIntegrations(deps, 'DELETE', `${CHAT_TIES_PATH}/${encodeURIComponent(id)}`);
  if (json === null) return 1;
  deps.stdout(options.json ? JSON.stringify(json, null, 2) : `${placeLabel} is no longer connected to a conversation.`);
  return 0;
}

/** How much of an answer one line of the list shows. */
const ANSWER_WORDS_MAX = 80;

/** `TieAnswerRow` of `src/dashboard/server/services/chat-tie-resend.ts`. */
interface ListedAnswer {
  readonly id: string;
  readonly at: string;
  readonly text: string;
}

function answerLine({ id, at, text }: ListedAnswer): string {
  const time = new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
  const words = [...text.replace(/[\s\p{Cc}]+/gu, ' ')].slice(0, ANSWER_WORDS_MAX).join('');
  return `  ${id}  ${time}  ${words}`;
}

/** Without `answer` it lists what can be sent, and posts nothing. */
export async function runIntegrationsSendAnswer(place: string, answer: string | undefined, options: { json?: boolean }, deps: IntegrationsDeps = defaultDeps()): Promise<number> {
  const tie = await connectionAt(deps, place);
  if (tie === null) return 1;
  const path = `${CHAT_TIES_PATH}/${encodeURIComponent(tie.id)}/answers`;
  const json = answer === undefined ? await callIntegrations(deps, 'GET', path) : await callIntegrations(deps, 'POST', path, { answer });
  if (json === null) return 1;
  if (options.json) {
    deps.stdout(JSON.stringify(json, null, 2));
  } else if (answer !== undefined) {
    deps.stdout(`Sent to ${tie.placeLabel}.`);
  } else {
    const { answers } = json as { readonly answers: readonly ListedAnswer[] };
    deps.stdout(
      answers.length === 0
        ? `The conversation of ${tie.placeLabel} has no answer yet.`
        : `The last answers of "${tie.conversation?.title ?? 'the conversation'}", newest first. Add an id to the command to send one to ${tie.placeLabel}, where everyone can read it:\n${answers.map(answerLine).join('\n')}`,
    );
  }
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
    .description(`Manage the Linear and Slack app installs, Google Chat and who may ask for work (see ${DOCS_PAGE}, ${SLACK_DOCS_PAGE} and ${GOOGLE_CHAT_DOCS_PAGE})`);
  integrations
    .command('list')
    .description("List installs, their allowlists and this machine's recent requests")
    .option('--json', 'Print the dashboard answer as JSON')
    .action((options: { json?: boolean }) => exitWith(runIntegrationsList(options)));
  integrations
    .command('install')
    .description('Print a link that installs (or reconnects) Overdeck in a Linear or Slack workspace, or connects Google Chat')
    .option('--provider <linear|slack|google-chat>', 'The app to install or connect (default: linear); slack and google-chat also turn on their requests on this machine')
    .option('--json', 'Print { url, expiresAt } as JSON')
    .action((options: { provider?: string; json?: boolean }) => exitWith(runIntegrationsInstall(options)));
  integrations
    .command('allow <user>')
    .description('Let a Linear, Slack or Google Chat user ask Overdeck for work: a user id, or an exact name from the member list')
    .option('--workspace <id-or-name>', 'The installation (needed when the account has several)')
    .option('--provider <linear|slack|google-chat>', 'Look only at the installations of this app')
    .option('--name <display-name>', 'Treat <user> as a user id of that app with this name; skips the member list')
    .option('--json', "Print the account's installs as JSON")
    .action((user: string, options: { workspace?: string; provider?: string; name?: string; json?: boolean }) => exitWith(runIntegrationsAllow(user, options)));
  integrations
    .command('disallow <user>')
    .description('Remove a user (id or exact name) from the allowlist; the installer or connected person cannot be removed')
    .option('--workspace <id-or-name>', 'The installation (needed when the account has several)')
    .option('--provider <linear|slack|google-chat>', 'Look only at the installations of this app')
    .option('--json', "Print the account's installs as JSON")
    .action((user: string, options: { workspace?: string; provider?: string; json?: boolean }) => exitWith(runIntegrationsDisallow(user, options)));
  integrations
    .command('uninstall')
    .description("Revoke Overdeck's Linear or Slack access, or disconnect Google Chat, and delete the installation, its allowlist and held events")
    .option('--workspace <id-or-name>', 'The installation (needed when the account has several)')
    .option('--provider <linear|slack|google-chat>', 'Look only at the installations of this app')
    .option('--yes', 'Confirm the uninstall')
    .option('--json', "Print the account's remaining installs as JSON")
    .action((options: { workspace?: string; provider?: string; yes?: boolean; json?: boolean }) => exitWith(runIntegrationsUninstall(options)));
  integrations
    .command('space-defaults [space] [project]')
    .description('Show the default project of each Google Chat space, or set the one of a space (id or exact name)')
    .option('--clear', "Remove the space's default, so Overdeck asks in the thread")
    .option('--workspace <id-or-name>', 'The Google Chat connection (needed when the account has several)')
    .option('--json', 'Print the dashboard answer as JSON')
    .action((space: string | undefined, project: string | undefined, options: { clear?: boolean; workspace?: string; json?: boolean }) =>
      exitWith(runIntegrationsSpaceDefaults(space, project, options)));
  integrations
    .command('connections')
    .description('List the Slack channels and Google Chat spaces that are connected to a conversation')
    .option('--json', 'Print the dashboard answer as JSON')
    .action((options: { json?: boolean }) => exitWith(runIntegrationsConnections(options)));
  integrations
    .command('connect-conversation <place> <conversation>')
    .description('Let a conversation (its name or conv/<id>) answer in a Slack channel or Google Chat space (id or exact name); everyone there can read the answers')
    .option('--workspace <id-or-name>', 'The installation (needed when the account has several)')
    .option('--provider <slack|google-chat>', 'Look only at the installations of this app')
    .option('--replace', 'Take the place from the conversation it is connected to now')
    .option('--json', 'Print the dashboard answer as JSON')
    .action((place: string, conversation: string, options: { workspace?: string; provider?: string; replace?: boolean; json?: boolean }) =>
      exitWith(runIntegrationsConnectConversation(place, conversation, options)));
  integrations
    .command('disconnect-conversation <place>')
    .description('End the connection of a channel or space (id or exact name) to its conversation')
    .option('--json', 'Print the dashboard answer as JSON')
    .action((place: string, options: { json?: boolean }) => exitWith(runIntegrationsDisconnectConversation(place, options)));
  integrations
    .command('send-answer <place> [answer]')
    .description('List the last answers of the conversation that is connected to a Google Chat space (id or exact name), or post one of them there again by its id')
    .option('--json', 'Print the dashboard answer as JSON')
    .action((place: string, answer: string | undefined, options: { json?: boolean }) => exitWith(runIntegrationsSendAnswer(place, answer, options)));
}
