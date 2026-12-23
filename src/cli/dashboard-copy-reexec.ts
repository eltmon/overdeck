/**
 * Run a dashboard launch command from a dashboard copy (PAN-7119, WI-2).
 *
 * When `serve`, `up`, `restart`, `connect` or `join` runs from an npm-managed
 * package root (an npx cache folder, the connect runtime, a global install),
 * the dashboard it starts must not run from files a later npx or npm run can
 * replace. This makes the copy (`src/lib/deploy/dashboard-copy.ts`) and re-runs
 * the same command from it, so everything derived from `packageRoot` (server
 * path, supervisor bundle, `pan` shim) points into the copy.
 *
 * Loaded only for launch verbs (`dashboardLaunchVerb` in `cli-preflight.ts`),
 * so other verbs pay nothing for it. The caller passes the verb in, so this
 * module imports nothing from `cli-preflight.ts` and makes no import cycle.
 */

import { spawn as spawnChildProcess, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';

import {
  ensureDashboardCopy,
  installKindOf,
  type InstallKind,
} from '../lib/deploy/dashboard-copy.js';
import { getOverdeckHome, packageRoot } from '../lib/paths.js';
import { exitCli } from './exit.js';

/** A verb that starts the dashboard (PAN-7119 D-4). */
export type DashboardLaunchVerb = 'serve' | 'up' | 'restart' | 'connect' | 'join';


export interface DashboardCopyReexecDeps {
  packageRoot: string;
  home: string;
  execPath: string;
  env: NodeJS.ProcessEnv;
  installKindOf: (root: string, home: string) => InstallKind | null;
  ensureDashboardCopy: typeof ensureDashboardCopy;
  readVersion: (root: string) => Promise<string>;
  spawn: (command: string, args: readonly string[], options: { stdio: 'inherit'; env: NodeJS.ProcessEnv }) => ChildProcess;
  onSignal: (signal: NodeJS.Signals, handler: () => void) => void;
  stderr: (line: string) => void;
  exit: (code: number) => Promise<never> | never;
}

const defaultDeps: DashboardCopyReexecDeps = {
  packageRoot,
  home: getOverdeckHome(),
  execPath: process.execPath,
  env: process.env,
  installKindOf,
  ensureDashboardCopy,
  readVersion: async (root) => {
    const version = (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version?: unknown }).version;
    return typeof version === 'string' ? version : '';
  },
  spawn: (command, args, options) => spawnChildProcess(command, [...args], options),
  onSignal: (signal, handler) => void process.on(signal, handler),
  stderr: (line) => void process.stderr.write(`${line}\n`),
  exit: exitCli,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the child to its end; resolve with the exit code to use. */
function runChild(copyRoot: string, argv: readonly string[], deps: DashboardCopyReexecDeps): Promise<number> {
  const child = deps.spawn(deps.execPath, [join(copyRoot, 'dist', 'cli', 'index.js'), ...argv.slice(2)], {
    stdio: 'inherit',
    env: deps.env,
  });
  // The terminal sends SIGINT and SIGHUP to the whole process group, so the
  // child gets them itself; the parent only has to outlive it.
  deps.onSignal('SIGINT', () => undefined);
  deps.onSignal('SIGHUP', () => undefined);
  deps.onSignal('SIGTERM', () => void child.kill('SIGTERM'));
  return new Promise((resolve) => {
    child.once('error', (error) => {
      deps.stderr(`Overdeck could not start its dashboard copy: ${errorMessage(error)}`);
      resolve(1);
    });
    child.once('exit', (code, signal) => {
      if (signal) resolve(128 + (osConstants.signals[signal] ?? 0));
      else resolve(code ?? 1);
    });
  });
}

/**
 * Make the dashboard copy for this npm-managed CLI and re-run the command from
 * it, exiting with its code. Returns (the command then runs in place) when
 * the root is not npm-managed, for `connect` under npx (it installs the
 * runtime and runs again from there), or when the copy cannot be made.
 */
export async function runFromDashboardCopy(
  verb: DashboardLaunchVerb,
  argv: readonly string[] = process.argv,
  overrides: Partial<DashboardCopyReexecDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };

  const kind = deps.installKindOf(deps.packageRoot, deps.home);
  if (kind === null || (verb === 'connect' && kind === 'npx')) return;

  let copyRoot: string;
  try {
    const version = await deps.readVersion(deps.packageRoot);
    ({ root: copyRoot } = await deps.ensureDashboardCopy({
      root: deps.packageRoot,
      kind,
      home: deps.home,
      onBuild: () => deps.stderr(`Preparing Overdeck ${version} for the dashboard (one time)…`),
    }));
  } catch (error) {
    deps.stderr(
      `Overdeck could not make its own copy of the dashboard (${errorMessage(error)}), so it runs from ${deps.packageRoot}. `
      + 'A later npx or npm run can break it until you restart it.',
    );
    return;
  }

  await deps.exit(await runChild(copyRoot, argv, deps));
}
