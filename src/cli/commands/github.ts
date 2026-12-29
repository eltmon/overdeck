/**
 * `pan github` (PAN-6896 WI-16): create the user's own GitHub App, and see what it lacks.
 *
 * `connect` drives the running dashboard, which holds the pending setup and receives GitHub's
 * answer. It prints what the App asks for before the browser opens. `status` reads the App's files
 * and asks GitHub itself, so it also works while the dashboard is down. Neither ever prints the
 * App's key or its webhook secret.
 */
import { hostname } from 'node:os';
import type { Command } from 'commander';
import {
  GITHUB_APP_RELAY_NOTICE,
  gitHubAppMissingCount,
  gitHubAppRowId,
  type GitHubAppCheck,
  type GitHubAppMissing,
  type GitHubAppRequirement,
  type GitHubAppSetupState,
  type GitHubAppView,
} from '@overdeck/contracts';

import { displayPath } from '../../lib/projects/path-containment.js';
import { userAccess } from '../../lib/user-access.js';
import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';

const POLL_MS = 2_000;
/** GitHub's own limit for the setup. */
const CONNECT_TIMEOUT_MS = 60 * 60_000;

export interface GitHubCommandDeps {
  call: (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; json: unknown }>;
  readState: () => Promise<GitHubAppSetupState>;
  readMissingFile: () => Promise<string | null>;
  readSlug: () => Promise<string | null>;
  check: () => Promise<GitHubAppCheck>;
  /** False where no browser can open, as over SSH. */
  hasBrowser: () => boolean;
  openBrowser: (url: string) => Promise<void>;
  /** The optional rows to also ask for, as picked ids; null when there is no terminal to ask on. */
  chooseOptional: (rows: readonly GitHubAppRequirement[]) => Promise<string[] | null>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

async function openInBrowser(url: string): Promise<void> {
  const [{ Effect }, { openBrowser }, { layer: nodeServicesLayer }] = await Promise.all([
    import('effect'),
    import('../../lib/browser.js'),
    import('@effect/platform-node/NodeServices'),
  ]);
  await Effect.runPromise(openBrowser(url).pipe(Effect.provide(nodeServicesLayer)));
}

async function defaultChooseOptional(rows: readonly GitHubAppRequirement[]): Promise<string[] | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const inquirer = (await import('inquirer')).default;
  const answer = await inquirer.prompt<{ optional: string[] }>([{
    type: 'checkbox',
    name: 'optional',
    message: 'Pick any optional rows to also ask for:',
    choices: rows.map((row) => ({ name: `${row.label}${accessText(row.access)}: ${row.reason}${alsoAsksText(row)}`, value: gitHubAppRowId(row), checked: false })),
  }]);
  return answer.optional;
}

export function defaultGitHubCommandDeps(): GitHubCommandDeps {
  const store = () => import('../../lib/github-app-credential-store.js');
  return {
    call: async (method, path, body) => {
      const response = await callDashboard(path, { method, ...(body === undefined ? {} : { body }) });
      if (!response.ok) return { status: response.status, json: { error: await errorText(response) } };
      return { status: response.status, json: await response.json() };
    },
    readState: async () => (await store()).readSetupState(),
    readMissingFile: async () => (await store()).readMissingAppFile(),
    readSlug: async () => (await store()).readAppSlug(),
    check: async () => {
      const [{ checkGitHubApp }, { withGitHubCaller }] = await Promise.all([
        import('../../lib/github-app-check.js'),
        import('../../lib/github-quota/caller-context.js'),
      ]);
      return withGitHubCaller('cli', () => checkGitHubApp());
    },
    hasBrowser: () => process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
    openBrowser: openInBrowser,
    chooseOptional: defaultChooseOptional,
    stdout: (text) => console.log(text),
    stderr: (text) => console.error(text),
  };
}

const installUrlFor = (slug: string): string => `https://github.com/apps/${slug}/installations/new`;

function accessText(access: GitHubAppRequirement['access']): string {
  if (access === null) return '';
  return access === 'write' ? ' (read and write)' : ' (read-only)';
}

/** ` Also asks for Actions (read-only).`, or `''` when the row brings no extra permission along (D-4). */
function alsoAsksText(row: GitHubAppRequirement): string {
  return row.alsoAsks ? ` Also asks for ${row.alsoAsks}.` : '';
}

function printRequirements(view: GitHubAppView, deps: GitHubCommandDeps): void {
  const required = view.requirements.filter(({ tier }) => tier === 'required');
  for (const [title, kind] of [['Permissions the App asks for:', 'permission'], ['Events it listens to:', 'event']] as const) {
    deps.stdout(title);
    for (const row of required) if (row.kind === kind) deps.stdout(`  ${row.label}${accessText(row.access)}: ${row.reason}`);
  }
  deps.stdout(`\n${GITHUB_APP_RELAY_NOTICE}\n`);
}

/** Prints the link always; opens it where a browser can. */
async function showLink(url: string, open: boolean, deps: GitHubCommandDeps): Promise<void> {
  deps.stdout(`  ${url}`);
  if (open) await deps.openBrowser(url).catch(() => undefined);
}

async function printCoveredProjects(deps: GitHubCommandDeps): Promise<void> {
  const answer = await deps.call('GET', '/api/github/identities').catch(() => null);
  const owners = (answer?.json as { owners?: Array<{ projects: Array<{ name: string; repo: string; mode: string }> }> } | undefined)?.owners ?? [];
  const covered = owners.flatMap(({ projects }) => projects).filter(({ mode }) => mode === 'app');
  if (covered.length === 0) {
    deps.stdout('No registered project uses a repository the App is installed on. pan doctor shows who acts on each one.');
    return;
  }
  deps.stdout('Overdeck now acts as the App on:');
  for (const { name, repo } of covered) deps.stdout(`  ${name} (${repo})`);
}

export interface ConnectOptions {
  org?: string;
  /** Commander's `--no-open` sets it to false. */
  open?: boolean;
  /** Comma-separated optional row ids, e.g. `issues:write,issue_comment`. Wins over the picker and asks nothing. */
  with?: string;
}

/** `--with` wins and asks nothing; else the terminal picks, or else each row and how to ask for one are printed. */
async function settleOptionalPicks(view: GitHubAppView, options: ConnectOptions, deps: GitHubCommandDeps): Promise<string[]> {
  if (options.with !== undefined) return options.with.split(',').map((id) => id.trim()).filter((id) => id.length > 0);
  const optionalRows = view.requirements.filter(({ tier }) => tier === 'optional');
  const chosen = await deps.chooseOptional(optionalRows);
  if (chosen !== null) return chosen;
  for (const row of optionalRows) deps.stdout(`  ${gitHubAppRowId(row)}: ${row.reason}${alsoAsksText(row)}`);
  if (optionalRows.length > 0) deps.stdout('Ask for one with: pan github connect --with <id>');
  return [];
}

/** Exit code: 0 once the App is connected, 1 on a refusal, a failure or after 60 minutes. */
export async function runGitHubConnect(options: ConnectOptions = {}, deps: GitHubCommandDeps = defaultGitHubCommandDeps()): Promise<number> {
  const open = options.open !== false && deps.hasBrowser();
  const readView = async () => (await deps.call('GET', '/api/github/app')).json as GitHubAppView;
  try {
    const first = await deps.call('GET', '/api/github/app');
    if (first.status !== 200) {
      deps.stderr((first.json as { error?: string }).error ?? `HTTP ${first.status}`);
      return 1;
    }
    const view = first.json as GitHubAppView;
    // An App that only waits for its installation, or one already connected, goes on from there
    // without asking again: the connect endpoint would just refuse it, after the picker asked for
    // nothing useful.
    if (view.state !== 'created' && view.state !== 'connected') {
      printRequirements(view, deps);
      const optional = await settleOptionalPicks(view, options, deps);
      const ownerFields = options.org === undefined ? { kind: 'user' } : { kind: 'organization', login: options.org };
      const owner = optional.length > 0 ? { ...ownerFields, optional } : ownerFields;
      const started = await deps.call('POST', '/api/github/app/connect', owner);
      if (started.status !== 200) {
        deps.stderr((started.json as { error?: string }).error ?? `HTTP ${started.status}`);
        return 1;
      }
      const { startUrl } = started.json as { startUrl: string };
      deps.stdout('Create the App on GitHub:');
      await showLink(startUrl, open, deps);
      if (!open) {
        const { port } = new URL(startUrl);
        deps.stdout(`To open it from another computer, first run there: ssh -L ${port}:localhost:${port} ${hostname()}`);
      }
      deps.stdout('Waiting for GitHub...');
    }
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    deps.stderr('Dashboard is not running. Start it with pan up.');
    return 1;
  }

  const endsAt = Date.now() + CONNECT_TIMEOUT_MS;
  let installShown = false;
  while (Date.now() < endsAt) {
    // A dashboard that restarts for a moment does not end the wait.
    const view = await readView().catch(() => null);
    if (view?.state === 'connected') {
      deps.stdout(`GitHub is connected${view.slug ? ` (${view.slug})` : ''}.`);
      await printCoveredProjects(deps);
      return 0;
    }
    if (view?.state === 'created' && !installShown && view.installUrl) {
      installShown = true;
      deps.stdout('The App exists. Now install it on your repositories:');
      await showLink(view.installUrl, open, deps);
      deps.stdout('Waiting for the installation...');
    }
    if (view?.state === 'none' && view.connect.state !== 'pending' && view.connect.state !== 'succeeded') {
      deps.stderr(view.connect.message ?? 'The dashboard restarted and lost this setup. Run pan github connect again.');
      if (view.connect.deleteUrl) deps.stderr(`If GitHub created an App, delete it first: ${view.connect.deleteUrl}`);
      return 1;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  deps.stderr('GitHub was not connected within 60 minutes. Run pan github connect again.');
  return 1;
}

const missingLine = (row: GitHubAppMissing): string =>
  `  ${row.label}${row.kind === 'event' ? ' (event)' : accessText(row.access)}: ${row.reason}`;

function printCheck(check: GitHubAppCheck, deps: GitHubCommandDeps): void {
  if (check.error !== null) {
    deps.stdout(check.error);
    return;
  }
  if (gitHubAppMissingCount(check) === 0) {
    deps.stdout('All required permissions and events are there.');
  } else {
    if (check.missing.length > 0) {
      deps.stdout('The App lacks:');
      for (const row of check.missing) deps.stdout(missingLine(row));
      deps.stdout(`Change it at ${check.permissionsUrl}`);
    }
    for (const installation of check.installations) {
      if (installation.missing.length === 0) continue;
      deps.stdout(`${installation.account} has not accepted:`);
      for (const row of installation.missing) deps.stdout(missingLine(row));
      deps.stdout(`Accept it at ${installation.reviewUrl}`);
    }
  }
  const optionalMissing = check.optionalMissing ?? [];
  let anyOptional = optionalMissing.length > 0;
  if (anyOptional) {
    deps.stdout('Optional, not granted (Overdeck works without them):');
    for (const row of optionalMissing) deps.stdout(missingLine(row));
  }
  for (const installation of check.installations) {
    const rows = installation.optionalMissing ?? [];
    if (rows.length === 0) continue;
    anyOptional = true;
    deps.stdout(`Optional, not accepted by ${installation.account}:`);
    for (const row of rows) deps.stdout(missingLine(row));
  }
  if (anyOptional) deps.stdout(`To add one: ${check.permissionsUrl}`);
}

/** Always exits 0 when it could read the setup; missing rows are a report, not a failure. */
export async function runGitHubStatus(options: { json?: boolean } = {}, deps: GitHubCommandDeps = defaultGitHubCommandDeps()): Promise<number> {
  const state = await deps.readState();
  const check = state === 'created' || state === 'connected' ? await deps.check() : null;
  const slug = await deps.readSlug() ?? check?.slug ?? null;
  const installUrl = slug === null ? null : installUrlFor(slug);
  if (options.json) {
    deps.stdout(JSON.stringify({ state, slug, installUrl, check }, null, 2));
    return 0;
  }
  switch (state) {
    case 'none':
      deps.stdout('Not connected (optional). Overdeck uses your gh login. Connect with: pan github connect');
      return 0;
    case 'incomplete':
      deps.stdout(`The setup is incomplete: ${await deps.readMissingFile()} is missing in ${displayPath(userAccess().githubAppDir)}/.`);
      return 0;
    case 'created':
      deps.stdout(`GitHub App ${slug ?? ''} is created but not installed on any repository.`.replace('  ', ' '));
      if (installUrl) deps.stdout(`Install it at ${installUrl}`);
      break;
    case 'connected':
      deps.stdout(`Connected${slug ? `: ${slug}` : ''}`);
      break;
  }
  if (check) printCheck(check, deps);
  return 0;
}

async function exitWith(code: Promise<number>): Promise<void> {
  const result = await code;
  const { exitCli } = await import('../exit.js');
  await exitCli(result);
}

export function registerGitHubCommands(program: Command): void {
  const github = program.command('github').description('Connect your own GitHub App and see what it lacks');
  github
    .command('connect')
    .description('Create your GitHub App, install it and connect it to this machine')
    .option('--org <login>', 'Create the App in this organization instead of your account')
    .option('--no-open', 'Print the links without opening a browser')
    .option('--with <rows>', 'Also ask for these optional rows, separated by commas (for example issues:write,issue_comment)')
    .action((options: ConnectOptions) => exitWith(runGitHubConnect(options)));
  github
    .command('status')
    .description('Show the GitHub App and every permission or event it lacks')
    .option('--json', 'Print the result as JSON')
    .action((options: { json?: boolean }) => exitWith(runGitHubStatus(options)));
}
