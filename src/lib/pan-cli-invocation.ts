import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { join } from 'node:path';

import { packageRoot } from './paths.js';

export interface PanCliInvocation {
  command: string;
  args: string[];
}

/** How a pan CLI child is launched beyond its argv. */
export interface PanCliLaunch {
  /**
   * PAN-6800: run the CLI in this transient `systemd-run --user --scope` unit,
   * so stopping the unit that spawned it (a dashboard reload) cannot kill it.
   * In scope mode systemd-run execs the CLI in place: the pid, exit code, cwd,
   * environment and inherited descriptors are the CLI's own.
   */
  systemdScope?: string;
}

/**
 * Invoke Overdeck's bundled CLI without relying on the dashboard process PATH.
 * GUI/service launches often omit the package-manager bin directory that owns
 * the `pan` shim, while the running Node executable and package bundle remain
 * stable and are sufficient to launch the CLI directly.
 */
export function panCliInvocation(
  args: readonly string[],
  runtime: { nodePath?: string; root?: string } = {},
  launch: PanCliLaunch = {},
): PanCliInvocation {
  const command = runtime.nodePath ?? process.execPath;
  const cliArgs = [join(runtime.root ?? packageRoot, 'dist', 'cli', 'index.js'), ...args];
  if (!launch.systemdScope) return { command, args: cliArgs };
  return {
    command: 'systemd-run',
    args: [
      '--user', '--scope',
      '--unit', launch.systemdScope,
      '--collect', '--quiet', '--same-dir',
      command, ...cliArgs,
    ],
  };
}

export function spawnPanCli(
  args: readonly string[],
  options: SpawnOptions = {},
  launch: PanCliLaunch = {},
): ChildProcess {
  const invocation = panCliInvocation(args, {}, launch);
  return spawn(invocation.command, invocation.args, options);
}
