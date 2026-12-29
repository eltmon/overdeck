/**
 * Enumerate host PIDs whose current working directory is inside a given
 * directory tree, via /proc/<pid>/cwd.
 *
 * This is the safe selector for "orphaned workspace processes" (leftover vite
 * watchers, npm/vitest runners spawned in a workspace). It deliberately does
 * NOT use `lsof +D <dir>`: Bun installs node_modules as hardlinks from a
 * global cache, so long-lived platform processes (the dashboard server, every
 * conversation's PTY supervisor) mmap native addons (e.g. pty.node) whose
 * inode also lives inside every workspace's node_modules. `lsof +D` reports
 * them as holding files "in" the workspace, and killing that list takes down
 * the dashboard and all live conversations (2026-07-16 incident: `pan close
 * PAN-2532` killed the dashboard and an active operator conversation).
 */
import { execFile } from 'child_process';
import { access, readdir, readFile, readlink, realpath } from 'fs/promises';
import { promisify } from 'util';

export async function pidsWithCwdUnder(dir: string): Promise<string[]> {
  const prefix = dir.endsWith('/') ? dir : `${dir}/`;
  const pids: string[] = [];
  let entries: string[];
  try {
    entries = await readdir('/proc');
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cwd = await readlink(`/proc/${entry}/cwd`);
      if (cwd === dir || cwd.startsWith(prefix)) pids.push(entry);
    } catch {
      // Process exited, or belongs to another user — not killable by us anyway.
    }
  }
  return pids;
}

export interface CwdProcess { pid: number; args: string }
type RunCommand = (file: string, args: string[]) => Promise<string>;

const execFileAsync = promisify(execFile);
const LIST_OPTIONS = { encoding: 'utf-8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 } as const;

/**
 * PAN-7991: the processes that work in `dir` or below it, with their command lines; null when they cannot be listed.
 * It answers "is this folder in use?", so it also works on macOS, where `lsof` lists the working folders only (never
 * `+D`, see above). A process of another user is not seen.
 */
export async function processesWithCwdUnder(
  dir: string,
  deps: { platform?: NodeJS.Platform; run?: RunCommand } = {},
): Promise<CwdProcess[] | null> {
  const run = deps.run ?? (async (file, args) => (await execFileAsync(file, args, LIST_OPTIONS)).stdout);
  try {
    const root = await realpath(dir);
    const isInside = (cwd: string): boolean => cwd === root || cwd.startsWith(`${root}/`);
    if ((deps.platform ?? process.platform) !== 'darwin') {
      await access('/proc/self/cwd');
      const pids = await pidsWithCwdUnder(root);
      return await Promise.all(pids.map(async (pid) => ({
        pid: Number(pid),
        args: (await readFile(`/proc/${pid}/cmdline`, 'utf-8').catch(() => '')).replaceAll('\0', ' ').trim(),
      })));
    }
    // lsof exits 1 when it could not read one of the processes, and still lists the others.
    const listing = await run('lsof', ['-a', '-d', 'cwd', '-Fpcn']).catch((error: { stdout?: unknown }) => {
      if (typeof error.stdout === 'string' && error.stdout) return error.stdout;
      throw error;
    });
    const found: CwdProcess[] = [];
    let pid = 0;
    let command = '';
    for (const line of listing.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('c')) command = line.slice(1);
      else if (line.startsWith('n') && isInside(line.slice(1))) {
        found.push({ pid, args: (await run('ps', ['-ww', '-o', 'args=', '-p', String(pid)]).catch(() => command)).trim() });
      }
    }
    return found;
  } catch {
    return null;
  }
}
