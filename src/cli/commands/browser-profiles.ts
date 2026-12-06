/**
 * `pan browser profiles`, `pan browser profile <verb>` and `pan browser reopen` (PAN-6044, P8 of
 * the browser epic PAN-6035, PRD §5.14): browser profiles, the profile rules for new tabs,
 * bindings, and moving a tab to another profile. Every verb calls the dashboard's browser
 * profile routes; a failure prints the route's message and exits 1.
 */
import type { Command } from 'commander';

import { browserRequest, tabLine, tabPath, type TabSnapshot } from './browser-request.js';

interface ProfileView {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly builtIn: boolean;
  readonly source: { readonly browserFamily: string; readonly profileName: string } | null;
  readonly owner: BindingScope | null;
  readonly bindings: readonly BindingScope[];
  readonly cookies: number | null;
  readonly openTabs: number;
}

type BindingScope =
  | { readonly kind: 'project'; readonly projectKey: string }
  | { readonly kind: 'issue'; readonly issueId: string }
  | { readonly kind: 'conversation'; readonly name: string };

interface ProfileList {
  readonly profiles: readonly ProfileView[];
  readonly defaultProfileId: string;
  readonly scope: string;
  readonly identity: string;
}

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  shared: 'Shared Default',
  project: 'One per project',
  workspace: 'One per workspace',
};

const scopeLabel = (scope: BindingScope) =>
  scope.kind === 'project' ? `project:${scope.projectKey}` : scope.kind === 'issue' ? `issue:${scope.issueId}` : `conversation:${scope.name}`;

const usageError = (message: string) => {
  console.error(message);
  process.exitCode = 1;
};

/** `project:KEY`, `issue:ID` or `conversation:NAME`; null after printing a usage error. */
export function parseScopeArgument(value: string): BindingScope | null {
  const separator = value.indexOf(':');
  const kind = separator === -1 ? '' : value.slice(0, separator);
  const ref = separator === -1 ? '' : value.slice(separator + 1);
  if (ref !== '') {
    if (kind === 'project') return { kind: 'project', projectKey: ref };
    if (kind === 'issue') return { kind: 'issue', issueId: ref.toUpperCase() };
    if (kind === 'conversation') return { kind: 'conversation', name: ref };
  }
  usageError(`Give the scope as project:KEY, issue:ID or conversation:NAME (got: ${value}).`);
  return null;
}

const profilePath = (profileId: string, verb?: string) =>
  `/api/browser/profiles/${encodeURIComponent(profileId)}${verb ? `/${verb}` : ''}`;

function profileLine(profile: ProfileView, defaultProfileId: string): string {
  const marker = profile.id === defaultProfileId ? '*' : ' ';
  const kind = profile.source ? `${profile.kind} from ${profile.source.browserFamily} (${profile.source.profileName})` : profile.kind;
  const cookies = profile.cookies === null ? '—' : String(profile.cookies);
  const bound = profile.bindings.length > 0 ? `  used by ${profile.bindings.map(scopeLabel).join(', ')}` : '';
  const owner = profile.owner ? `  for ${scopeLabel(profile.owner)}` : '';
  return `${marker} ${profile.id}  ${profile.name}  ${kind}  cookies ${cookies}  tabs ${profile.openTabs}${owner}${bound}`;
}

export async function browserProfilesCommand(options: { json?: boolean }): Promise<void> {
  const answer = await browserRequest('/api/browser/profiles', { method: 'GET' });
  if (!answer) return;
  const list = answer.body as ProfileList;
  if (options.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  for (const profile of list.profiles) console.log(profileLine(profile, list.defaultProfileId));
  console.log(`New tabs use: ${SCOPE_LABELS[list.scope] ?? list.scope}; * marks the default profile.`);
}

export async function browserProfileCreateCommand(
  name: string,
  options: { project?: string; issue?: string; conversation?: string },
): Promise<void> {
  const given = [options.project, options.issue, options.conversation].filter((value) => value !== undefined);
  if (given.length > 1) return usageError('Give one of --project, --issue or --conversation.');
  const bindTo: BindingScope | undefined =
    options.project !== undefined
      ? { kind: 'project', projectKey: options.project }
      : options.issue !== undefined
        ? { kind: 'issue', issueId: options.issue.toUpperCase() }
        : options.conversation !== undefined
          ? { kind: 'conversation', name: options.conversation }
          : undefined;
  const answer = await browserRequest('/api/browser/profiles', {
    method: 'POST',
    body: { name, ...(bindTo === undefined ? {} : { bindTo }) },
  });
  if (!answer) return;
  const profile = answer.body as ProfileView;
  console.log(`Created profile ${profile.id} (${profile.name}).`);
}

export async function browserProfileRenameCommand(profileId: string, name: string): Promise<void> {
  const answer = await browserRequest(profilePath(profileId), { method: 'PATCH', body: { name } });
  if (answer) console.log(`Renamed ${profileId} to ${(answer.body as ProfileView).name}.`);
}

export async function browserProfileDeleteCommand(profileId: string): Promise<void> {
  const answer = await browserRequest(profilePath(profileId), { method: 'DELETE' });
  if (!answer) return;
  const { closedTabs } = answer.body as { closedTabs: number };
  console.log(`Deleted ${profileId}; closed ${closedTabs} tab${closedTabs === 1 ? '' : 's'}.`);
}

export async function browserProfileClearCommand(profileId: string, options: { google?: boolean }): Promise<void> {
  const answer = await browserRequest(profilePath(profileId, 'clear-cookies'), {
    method: 'POST',
    body: { scope: options.google ? 'google' : 'all' },
  });
  if (!answer) return;
  const { removed, reloadedTabs } = answer.body as { removed: number; reloadedTabs: number };
  const reloaded = reloadedTabs > 0 ? `; ${reloadedTabs} open tab${reloadedTabs === 1 ? '' : 's'} will reload` : '';
  console.log(`Cleared ${removed} ${options.google ? 'Google ' : ''}cookie${removed === 1 ? '' : 's'} from ${profileId}${reloaded}.`);
}

async function putSettings(body: Record<string, string>): Promise<Record<string, string> | null> {
  const answer = await browserRequest('/api/browser/settings', { method: 'PUT', body });
  return answer ? (answer.body as Record<string, string>) : null;
}

export async function browserProfileDefaultCommand(profileId: string): Promise<void> {
  const settings = await putSettings({ defaultProfileId: profileId });
  if (settings) console.log(`New tabs use ${settings.defaultProfileId} when no rule picks another profile.`);
}

export async function browserProfileScopeCommand(scope: string): Promise<void> {
  if (!Object.hasOwn(SCOPE_LABELS, scope)) return usageError('Give the scope as shared, project or workspace.');
  const settings = await putSettings({ scope });
  if (settings) console.log(`New tabs use: ${SCOPE_LABELS[settings.scope ?? scope]}.`);
}

export async function browserProfileUseCommand(scopeArgument: string, profileId: string): Promise<void> {
  const scope = parseScopeArgument(scopeArgument);
  if (!scope) return;
  const inherit = profileId === 'inherit';
  const answer = await browserRequest('/api/browser/profile-bindings', {
    method: 'PUT',
    body: { scope, profileId: inherit ? null : profileId },
  });
  if (!answer) return;
  console.log(inherit ? `New tabs in ${scopeLabel(scope)} follow the profile rules again.` : `New tabs in ${scopeLabel(scope)} use ${profileId}.`);
}

export async function browserReopenCommand(tabId: string, options: { profile?: string; json?: boolean }): Promise<void> {
  if (options.profile === undefined) return usageError('Give the profile to reopen the tab in: --profile <id>.');
  const answer = await browserRequest(tabPath(tabId, 'reopen'), { method: 'POST', body: { profileId: options.profile } });
  if (!answer) return;
  const tab = answer.body as TabSnapshot;
  console.log(options.json ? JSON.stringify(tab, null, 2) : tabLine(tab));
}

export function registerBrowserProfileCommands(browser: Command): void {
  browser
    .command('profiles')
    .description('List browser profiles with their cookies, tabs and bindings')
    .option('--json', 'Print the list as JSON')
    .action((options: { json?: boolean }) => browserProfilesCommand(options));

  const profile = browser.command('profile').description('Create, rename, delete and clear browser profiles, and choose which one new tabs use');

  profile
    .command('create <name>')
    .description('Create a profile, optionally used by new tabs of a project, issue workspace or conversation')
    .option('--project <key>', 'New tabs of this project use the profile')
    .option('--issue <id>', 'New tabs of this issue workspace use the profile')
    .option('--conversation <name>', 'New tabs of this conversation use the profile')
    .action((name: string, options: { project?: string; issue?: string; conversation?: string }) =>
      browserProfileCreateCommand(name, options),
    );

  profile
    .command('rename <id> <name>')
    .description('Rename a profile')
    .action((profileId: string, name: string) => browserProfileRenameCommand(profileId, name));

  profile
    .command('delete <id>')
    .description('Delete a profile: closes its tabs and removes its cookies and site settings')
    .action((profileId: string) => browserProfileDeleteCommand(profileId));

  profile
    .command('clear <id>')
    .description("Clear a profile's cookies (--google clears only Google's)")
    .option('--google', 'Clear only google.com cookies')
    .action((profileId: string, options: { google?: boolean }) => browserProfileClearCommand(profileId, options));

  profile
    .command('default <id>')
    .description('The profile new tabs use when no binding or scope rule picks another')
    .action((profileId: string) => browserProfileDefaultCommand(profileId));

  profile
    .command('scope <scope>')
    .description('New tabs use: shared (the default profile), project (one per project) or workspace (one per workspace)')
    .action((scope: string) => browserProfileScopeCommand(scope));

  profile
    .command('use <scope> <id>')
    .description('New tabs of project:KEY, issue:ID or conversation:NAME use profile <id> (inherit removes the binding)')
    .action((scope: string, profileId: string) => browserProfileUseCommand(scope, profileId));

  browser
    .command('reopen <tabId>')
    .description("Open a tab's page again in another profile, then close the old tab")
    .requiredOption('--profile <id>', 'The profile to reopen the tab in')
    .option('--json', 'Print the tab as JSON')
    .action((tabId: string, options: { profile?: string; json?: boolean }) => browserReopenCommand(tabId, options));
}
