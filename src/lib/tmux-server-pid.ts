/**
 * PAN-6440: async lookup of the managed tmux server PID for server-reachable code.
 * `findManagedServerPid()` in tmux.ts runs `systemctl` and `pgrep` with execFileSync, which
 * blocks the dashboard's event loop; conversation stop used it on every stop. This module asks
 * systemd asynchronously and otherwise reads the process table the caller already has.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getManagedTmuxSocketName, MANAGED_TMUX_SERVER_UNIT } from './tmux.js';

const execFileAsync = promisify(execFile);

/** What `pgrep -f "tmux -L <socket>"` would return first: the lowest matching PID. */
export function findManagedServerPidFromRows(
  rows: ReadonlyArray<{ pid: number; args: string }>,
  socketName: string = getManagedTmuxSocketName(),
): number | undefined {
  const needle = `tmux -L ${socketName}`;
  let found: number | undefined;
  for (const row of rows) {
    if (row.pid === process.pid || !row.args.includes(needle)) continue;
    if (found === undefined || row.pid < found) found = row.pid;
  }
  return found;
}

/** Async findManagedServerPid(): systemd's MainPID on Linux, then the given process table. */
export async function findManagedServerPidAsync(
  rows: ReadonlyArray<{ pid: number; args: string }>,
): Promise<number | undefined> {
  if (process.platform === 'linux') {
    try {
      const { stdout } = await execFileAsync(
        'systemctl',
        ['--user', 'show', '--property=MainPID', '--value', MANAGED_TMUX_SERVER_UNIT],
        { encoding: 'utf-8', timeout: 2_000 },
      );
      const mainPid = Number.parseInt(stdout.trim(), 10);
      if (Number.isInteger(mainPid) && mainPid > 0) return mainPid;
    } catch {
      // Unit not loaded or systemctl unavailable: fall back to the process table.
    }
  }
  return findManagedServerPidFromRows(rows);
}
