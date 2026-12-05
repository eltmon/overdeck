/**
 * `pan browser <verb>` (PAN-6037, P1 of the browser epic PAN-6035, PRD §5.12): Overdeck's
 * server-owned browser. `setup` runs on this host; every other verb calls the dashboard's
 * browser routes. An engine that cannot start prints its message, then `Fix: <command>`,
 * and exits 1. Implementations load lazily inside each action.
 */
import type { Command } from 'commander';

import { callDashboard, isDashboardUnreachable } from './dashboard-call.js';

const NOT_RUNNING = 'The dashboard is not running. Start it with `pan up`.';

interface FailureBody {
  readonly error?: unknown;
  readonly message?: unknown;
  readonly fixCommand?: unknown;
}

/** Prints a failure: its message, then a `Fix:` line when the body names a fix. */
export function printFailure(body: FailureBody | null, status: number): void {
  const message = typeof body?.message === 'string' ? body.message : typeof body?.error === 'string' ? body.error : `HTTP ${status}`;
  console.error(message);
  if (typeof body?.fixCommand === 'string' && body.fixCommand !== '') console.error(`Fix: ${body.fixCommand}`);
  process.exitCode = 1;
}

/** Calls a browser route; returns its JSON body, or null after printing the failure. */
export async function browserRequest(
  path: string,
  init: { readonly method: string; readonly body?: unknown },
): Promise<{ status: number; body: unknown } | null> {
  let response: Response;
  try {
    response = await callDashboard(path, init);
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    console.error(NOT_RUNNING);
    process.exitCode = 1;
    return null;
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    printFailure(body as FailureBody | null, response.status);
    return null;
  }
  return { status: response.status, body };
}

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
}
