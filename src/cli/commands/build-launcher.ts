/** PAN-7253: `pan reload` lets the build it deploys start its own server (`../dashboard-launcher.ts`). */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import type { BootGateState } from '../../lib/boot-gates.js';
import { StageError, type DashboardSpawnHandle } from '../../lib/platform-lifecycle.js';
import { detachedServerHandle, systemdServerHandle } from './restart.js';

const execFileAsync = promisify(execFile);
const CHECK_LIMIT_MS = 20_000;
/** Longer than the launcher's own limit for `systemd-run` (30 s), so that its answer arrives first. */
const LAUNCH_LIMIT_MS = 60_000;

export interface LaunchRequest {
  readonly serverPath: string;
  readonly repoRoot: string;
  /** Resolved by the caller, so that no variable of the shell changes them (PAN-3899). */
  readonly bootGates: BootGateState;
}
export type LaunchAnswer = { ready: true } | { unit: string } | { pid: number | null } | { error: string };

function lastLine(stdout: unknown): LaunchAnswer | null {
  try {
    return JSON.parse(String(stdout).trim().split('\n').at(-1) ?? '') as LaunchAnswer;
  } catch {
    return null;
  }
}

/**
 * The launcher in the build of `serverPath`, or null when it has none or it does not run. Ask before the old
 * server stops: afterwards there is no second try, because a launcher that failed may have started a server.
 */
export async function findBuildLauncher(serverPath: string): Promise<string | null> {
  const launcher = join(dirname(serverPath), '..', 'dashboard-launcher.js');
  if (!existsSync(launcher)) return null;
  const answer = await execFileAsync(process.execPath, [launcher, '--check'], { timeout: CHECK_LIMIT_MS })
    .then(({ stdout }) => lastLine(stdout), () => null);
  return answer !== null && 'ready' in answer ? launcher : null;
}

/** What the launcher says to the operator, such as the PAN-2804 warning, is on its stderr. */
function passOn(stderr: unknown): void {
  if (stderr) process.stderr.write(String(stderr));
}

/** Rejects with a `StageError`, as a failed start in this process does. */
export async function startWithBuildLauncher(launcher: string, request: LaunchRequest): Promise<DashboardSpawnHandle> {
  const answer = await execFileAsync(process.execPath, [launcher, JSON.stringify(request)], { timeout: LAUNCH_LIMIT_MS })
    .then(({ stdout, stderr }) => {
      passOn(stderr);
      return lastLine(stdout);
    }, (error: { stdout?: unknown; stderr?: unknown; killed?: boolean; message?: string }) => {
      passOn(error.stderr);
      return lastLine(error.stdout) ?? { error: error.killed ? `no answer within ${LAUNCH_LIMIT_MS / 1_000} s` : String(error.message) };
    });
  if (answer !== null && 'unit' in answer) return systemdServerHandle(answer.unit);
  if (answer !== null && 'pid' in answer) return detachedServerHandle(answer.pid ?? undefined);
  throw new StageError({
    stage: 'dashboard',
    reason: `The launcher of the new build did not start the server: ${answer !== null && 'error' in answer ? answer.error : 'unreadable answer'}`,
  });
}
