/**
 * The browser profile lock (PAN-6037, D-10).
 *
 * A persistent Chromium profile admits one browser. The host writes
 * `~/.overdeck/browser/host.lock` (`{ pid, startedAt }`) before its first engine start.
 * A lock that names another live process means another Overdeck server owns the
 * profile: the engine fails with `profile_in_use` and nothing is killed. A stale lock
 * means a server died and may have left Chromium running on the profile; those
 * processes are found with `ps` (Linux and macOS), sent SIGTERM, then SIGKILL after
 * 5 s, and the lock is taken. A peer dashboard with its own OVERDECK_HOME has its own
 * lock and profile, so it is never refused by the primary's lock.
 */
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';
import type { BrowserEngineFailure } from './engine.js';

const execFileAsync = promisify(execFile);

export const ORPHAN_KILL_GRACE_MS = 5_000;

export function browserHomeDir(): string {
  return join(getOverdeckHome(), 'browser');
}

export function browserProfilesDir(): string {
  return join(browserHomeDir(), 'profiles');
}

export interface HostLockDeps {
  readonly lockPath: string;
  readonly profilesDir: string;
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  readonly now: () => Date;
  /** Lock file text; rejects when the file is absent. */
  readonly readLock: (path: string) => Promise<string>;
  readonly writeLock: (path: string, text: string) => Promise<void>;
  readonly removeLock: (path: string) => Promise<void>;
  readonly isAlive: (pid: number) => boolean;
  readonly listProcesses: () => Promise<ReadonlyArray<{ readonly pid: number; readonly args: string }>>;
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function parsePsOutput(stdout: string): Array<{ pid: number; args: string }> {
  const processes: Array<{ pid: number; args: string }> = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) processes.push({ pid: Number(match[1]), args: match[2]! });
  }
  return processes;
}

export function defaultHostLockDeps(overrides: Partial<HostLockDeps> = {}): HostLockDeps {
  return {
    lockPath: join(browserHomeDir(), 'host.lock'),
    profilesDir: browserProfilesDir(),
    pid: process.pid,
    platform: process.platform,
    now: () => new Date(),
    readLock: (path) => readFile(path, 'utf8'),
    writeLock: async (path, text) => {
      // The browser directory holds the profiles (cookies), so only the owner may read it.
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await chmod(dirname(path), 0o700);
      await writeFile(path, text, 'utf8');
    },
    removeLock: (path) => rm(path, { force: true }),
    isAlive: isProcessAlive,
    listProcesses: async () => {
      const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], { maxBuffer: 16 * 1024 * 1024 });
      return parsePsOutput(stdout);
    },
    kill: (pid, signal) => process.kill(pid, signal),
    ...overrides,
  };
}

async function readLockPid(deps: HostLockDeps): Promise<number | null> {
  let text: string;
  try {
    text = await deps.readLock(deps.lockPath);
  } catch {
    return null;
  }
  try {
    const pid = (JSON.parse(text) as { pid?: unknown }).pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Chromium processes still running on a profile under `profilesDir`. */
async function findOrphans(deps: HostLockDeps): Promise<number[]> {
  const flag = `--user-data-dir=${deps.profilesDir}`;
  let processes: ReadonlyArray<{ readonly pid: number; readonly args: string }>;
  try {
    processes = await deps.listProcesses();
  } catch {
    return [];
  }
  return processes
    .filter((entry) => entry.pid !== deps.pid)
    .filter((entry) => {
      const at = entry.args.indexOf(flag);
      if (at < 0) return false;
      const next = entry.args[at + flag.length];
      return next === undefined || next === sep || next === '/' || next === ' ' || next === '"';
    })
    .map((entry) => entry.pid);
}

function signal(deps: HostLockDeps, pid: number, name: NodeJS.Signals): void {
  try {
    deps.kill(pid, name);
  } catch {
    // Already gone.
  }
}

async function reapOrphans(deps: HostLockDeps): Promise<void> {
  if (deps.platform === 'win32') return;
  const orphans = await findOrphans(deps);
  if (orphans.length === 0) return;
  for (const pid of orphans) signal(deps, pid, 'SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, ORPHAN_KILL_GRACE_MS));
  for (const pid of orphans) {
    if (deps.isAlive(pid)) signal(deps, pid, 'SIGKILL');
  }
}

/**
 * Takes the profile lock for this process. Returns a `profile_in_use` failure when
 * another live process holds it.
 */
export async function acquireHostLock(deps: HostLockDeps = defaultHostLockDeps()): Promise<BrowserEngineFailure | null> {
  const holder = await readLockPid(deps);
  if (holder !== null && holder !== deps.pid && deps.isAlive(holder)) {
    return {
      ok: false,
      reason: 'profile_in_use',
      message: `Another Overdeck server (pid ${holder}) owns the browser profile in ${dirname(deps.profilesDir)}. Stop it, or run this dashboard with its own OVERDECK_HOME. If no other Overdeck server runs (pid ${holder} is now another program), remove ${deps.lockPath}.`,
      fixCommand: null,
    };
  }
  if (holder !== deps.pid) await reapOrphans(deps);
  await deps.writeLock(deps.lockPath, JSON.stringify({ pid: deps.pid, startedAt: deps.now().toISOString() }));
  return null;
}

/** Removes the lock when this process holds it. */
export async function releaseHostLock(deps: HostLockDeps = defaultHostLockDeps()): Promise<void> {
  if ((await readLockPid(deps)) === deps.pid) await deps.removeLock(deps.lockPath);
}
