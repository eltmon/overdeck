/**
 * `pan browser <verb>` (PAN-6037, P1 of the browser epic PAN-6035, PRD §5.12): Overdeck's
 * server-owned browser. `setup` runs on this host; every other verb calls the dashboard's
 * browser routes. An engine that cannot start prints its message, then `Fix: <command>`,
 * and exits 1. Implementations load lazily inside each action.
 */
import type { Command } from 'commander';

import { agentHistory, openEnvironmentPort, registerBrowserAgentCommands } from './browser-agent.js';
import { registerBrowserObserveCommands } from './browser-observe.js';
import { registerBrowserProfileCommands } from './browser-profiles.js';
import { registerBrowserImportCookiesCommand } from './browser-import-cookies.js';
import { registerBrowserSiteCommands } from './browser-sites.js';
import { registerBrowserDevServerCommands } from './browser-dev-servers.js';
import { registerBrowserCaptureCommands } from './browser-captures.js';
import { registerBrowserExtensionCommands } from './browser-extensions.js';
import { browserRequest, printFailure, tabLine, tabPath, tabVerb, type TabSnapshot } from './browser-request.js';

export { browserRequest, printFailure, tabLine, tabPath, tabVerb, type TabSnapshot };

interface StatusBody {
  readonly engine:
    | { readonly ok: true; readonly provider: string; readonly executablePath: string; readonly version: string | null; readonly running: boolean; readonly sandbox: boolean }
    | { readonly ok: false; readonly reason: string; readonly message: string; readonly fixCommand: string | null; readonly libraries?: readonly string[] };
  readonly warnings: readonly string[];
  readonly tabs: { readonly total: number; readonly live: number; readonly maxTabs: number };
  readonly memorySaver: { readonly enabled: boolean; readonly idleHours: number };
}

export async function browserStatusCommand(options: { json?: boolean }): Promise<void> {
  const answer = await browserRequest('/api/browser/status', { method: 'GET' });
  if (!answer) return;
  const status = answer.body as StatusBody;
  if (options.json) console.log(JSON.stringify(status, null, 2));
  if (!status.engine.ok) {
    if (!options.json) printFailure(status.engine, 200);
    process.exitCode = 1;
    return;
  }
  if (options.json) return;
  const engine = status.engine;
  console.log(
    `Engine: ${engine.provider} Chromium${engine.version ? ` ${engine.version}` : ''}, ${engine.running ? 'running' : 'not running'}, sandbox ${engine.sandbox ? 'on' : 'off'}`,
  );
  console.log(`  ${engine.executablePath}`);
  console.log(`Tabs: ${status.tabs.total} (${status.tabs.live} live), at most ${status.tabs.maxTabs}`);
  console.log(
    status.memorySaver.enabled
      ? `Memory Saver: on, frees tabs unviewed for ${status.memorySaver.idleHours} h`
      : 'Memory Saver: off',
  );
  if (status.warnings.includes('no_fonts')) {
    console.log('Warning: this host has no system fonts, so pages render no text. Run `sudo pan browser setup`.');
  }
}

export async function browserSetupCommand(options: { json?: boolean }): Promise<void> {
  const [{ readBrowserConfig }, { browserSetupCommand: setupCommandLine }, { defaultBrowserSetupDeps, runSetup }] = await Promise.all([
    import('../../lib/browser/config.js'),
    import('../../lib/browser/preview-browser-host.js'),
    import('../../lib/browser/setup.js'),
  ]);
  const messages: string[] = [];
  const result = await runSetup(
    defaultBrowserSetupDeps(readBrowserConfig(), setupCommandLine(), {
      log: (line) => (options.json ? void messages.push(line) : console.log(line)),
    }),
  );
  if (options.json) console.log(JSON.stringify({ ...result, messages }, null, 2));
  process.exitCode = result.exitCode;
}

interface OwnerFlags {
  readonly conversation?: string;
  readonly issue?: string;
}

/** `--conversation` or `--issue`, or floating; null after printing a usage error. */
function ownerFromFlags(flags: OwnerFlags): { kind: 'conversation'; name: string } | { kind: 'issue'; issueId: string } | { kind: 'floating' } | null {
  if (flags.conversation !== undefined && flags.issue !== undefined) {
    console.error('Give --conversation or --issue, not both.');
    process.exitCode = 1;
    return null;
  }
  if (flags.conversation !== undefined) return { kind: 'conversation', name: flags.conversation };
  if (flags.issue !== undefined) return { kind: 'issue', issueId: flags.issue };
  return { kind: 'floating' };
}

export async function browserTabsCommand(options: OwnerFlags & { all?: boolean; json?: boolean }): Promise<void> {
  if (options.conversation !== undefined && options.issue !== undefined) {
    console.error('Give --conversation or --issue, not both.');
    process.exitCode = 1;
    return;
  }
  const query = new URLSearchParams();
  if (options.conversation !== undefined) query.set('conversation', options.conversation);
  if (options.issue !== undefined) query.set('issue', options.issue);
  if (options.all) query.set('hidden', '1');
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  const answer = await browserRequest(`/api/browser/tabs${suffix}`, { method: 'GET' });
  if (!answer) return;
  const listed = answer.body as { readonly tabs: readonly TabSnapshot[] };
  if (options.json) {
    console.log(JSON.stringify(listed, null, 2));
    return;
  }
  if (listed.tabs.length === 0) console.log('No browser tabs.');
  for (const tab of listed.tabs) console.log(tabLine(tab));
}

export async function browserOpenCommand(
  url: string | undefined,
  options: OwnerFlags & { hidden?: boolean; force?: boolean; json?: boolean; profile?: string; render?: string },
): Promise<void> {
  const owner = ownerFromFlags(options);
  if (!owner) return;
  // PAN-6050: only a streamed tab can be asked for; the desktop app decides native render.
  if (options.render !== undefined && options.render !== 'server') {
    console.error("--render takes only server (a streamed tab even in the desktop app).");
    process.exitCode = 1;
    return;
  }
  await tabVerb(
    '/api/browser/tabs',
    {
      owner,
      ...(url === undefined ? {} : { url }),
      ...(options.profile === undefined ? {} : { profileId: options.profile }),
      ...(options.hidden ? { hidden: true } : {}),
      ...(options.force ? { force: true } : {}),
      ...(options.render === 'server' ? { render: 'server' } : {}),
    },
    options.json,
  );
}

/** PAN-6047 WI-22: `open --port` goes to the agent open route as an environment-port target. */
export async function browserOpenPortCommand(
  url: string | undefined,
  options: OwnerFlags & { hidden?: boolean; force?: boolean; json?: boolean; profile?: string; port?: string; path?: string; https?: boolean },
): Promise<void> {
  if (url !== undefined || options.conversation !== undefined || options.issue !== undefined || options.profile !== undefined || options.hidden || options.force) {
    console.error('--port opens a port of your own environment: give no URL, owner, profile, --hidden or --force with it.');
    process.exitCode = 1;
    return;
  }
  await openEnvironmentPort({ port: options.port!, ...(options.path === undefined ? {} : { path: options.path }), ...(options.https ? { https: true } : {}), ...(options.json ? { json: true } : {}) });
}

export async function browserCloseCommand(tabId: string): Promise<void> {
  const answer = await browserRequest(tabPath(tabId), { method: 'DELETE' });
  if (answer) console.log(`Closed ${tabId}.`);
}

export function registerBrowserCommands(program: Command): void {
  const browser = program
    .command('browser')
    .description("Overdeck's server-owned browser: host setup, engine status and tabs");

  browser
    .command('setup')
    .description("Ready this host for Overdeck's browser: download Chromium; on Linux allow its sandbox and install libraries and fonts (root steps under sudo)")
    .option('--json', 'Print the result as JSON')
    .action((options: { json?: boolean }) => browserSetupCommand(options));

  browser
    .command('status')
    .description('Show the browser engine, its tabs and Memory Saver')
    .option('--json', 'Print the status as JSON')
    .action((options: { json?: boolean }) => browserStatusCommand(options));

  browser
    .command('tabs')
    .description('List browser tabs (hidden tabs with --all)')
    .option('--conversation <name>', "Only this conversation's tabs")
    .option('--issue <id>', "Only this issue workspace's tabs")
    .option('--all', 'Include hidden tabs')
    .option('--json', 'Print the list as JSON')
    .action((options: OwnerFlags & { all?: boolean; json?: boolean }) => browserTabsCommand(options));

  browser
    .command('open [url]')
    .description('Open a tab, owned by a conversation, an issue workspace or nobody')
    .option('--conversation <name>', 'Owner: a conversation')
    .option('--issue <id>', 'Owner: an issue workspace')
    .option('--hidden', 'Keep the tab out of default listings')
    .option('--profile <id>', 'Open the tab in this browser profile (default: the profile rules choose)')
    .option('--force', 'Start the engine even under CPU or memory pressure')
    .option('--render <mode>', 'server: open a streamed tab even in the desktop app')
    .option('--json', 'Print the tab as JSON')
    .option('--port <n>', "Agents: open this port of your environment (localhost on your issue's machine) instead of a URL")
    .option('--path <path>', 'With --port: the path, starting with / (default /)')
    .option('--https', 'With --port: use https')
    .action((url: string | undefined, options: OwnerFlags & { hidden?: boolean; force?: boolean; json?: boolean; profile?: string; render?: string; port?: string; path?: string; https?: boolean }) =>
      options.port === undefined ? browserOpenCommand(url, options) : browserOpenPortCommand(url, options),
    );

  browser
    .command('close <tabId>')
    .description('Close a tab')
    .action((tabId: string) => browserCloseCommand(tabId));

  browser
    .command('navigate <tabId> <url>')
    .description('Load a URL in a tab')
    .option('--force', 'Start the engine even under CPU or memory pressure')
    .action((tabId: string, url: string, options: { force?: boolean }) =>
      tabVerb(tabPath(tabId, 'navigate'), { url, ...(options.force ? { force: true } : {}) }),
    );

  browser
    .command('reload [tabId]')
    .description('Reload a tab (--hard bypasses the cache); without an id, your current agent tab')
    .option('--hard', 'Bypass the cache')
    .action((tabId: string | undefined, options: { hard?: boolean }) =>
      tabId === undefined ? agentHistory('reload') : tabVerb(tabPath(tabId, 'reload'), options.hard ? { ignoreCache: true } : {}),
    );

  browser
    .command('back [tabId]')
    .description("Go back in a tab's history; without an id, your current agent tab")
    .action((tabId: string | undefined) => (tabId === undefined ? agentHistory('back') : tabVerb(tabPath(tabId, 'history'), { delta: -1 })));

  browser
    .command('forward [tabId]')
    .description("Go forward in a tab's history; without an id, your current agent tab")
    .action((tabId: string | undefined) => (tabId === undefined ? agentHistory('forward') : tabVerb(tabPath(tabId, 'history'), { delta: 1 })));

  browser
    .command('load <tabId>')
    .description('Give an unloaded, crashed or unavailable tab a live page again')
    .option('--force', 'Start the engine even under CPU or memory pressure')
    .action((tabId: string, options: { force?: boolean }) =>
      tabVerb(tabPath(tabId, 'load'), options.force ? { force: true } : {}),
    );

  // PAN-6042: the agent verbs on the tab the operator sees (goto, snapshot, click, ...).
  registerBrowserAgentCommands(browser);
  registerBrowserObserveCommands(browser);
  // PAN-6044: profiles, bindings, reopen; identity, site settings, certificates, permissions.
  registerBrowserProfileCommands(browser);
  registerBrowserImportCookiesCommand(browser);
  registerBrowserSiteCommands(browser);
  registerBrowserDevServerCommands(browser); // PAN-6047
  registerBrowserCaptureCommands(browser);
  // PAN-6048: extensions (operator verbs) and the agent verbs extension list|reload.
  registerBrowserExtensionCommands(browser);
}
