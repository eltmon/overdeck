/**
 * PAN-5754 D-10: the isolated-launcher root registry.
 *
 * Each isolated launcher writes `<home>/isolation/roots/<agentId>.json` holding its pid and kernel
 * start time (field 22 of /proc/<pid>/stat) before it starts the harness; the launcher line is
 * `rootRegistrationLauncherLine` in `launcher-lines.ts`. `roots/` lies outside every isolated
 * agent's writable paths. An entry whose pid is gone, or whose start time differs (the pid was
 * reused), is stale: `readLiveRoots` ignores and deletes it. Async file I/O only (NFR-1), and
 * the fd reads of one scan are bounded to `PROC_SCAN_CONCURRENCY` in flight (PAN-6136 D-8), so a
 * scan of large process trees leaves libuv pool threads free for the rest of the server.
 */
import { readdir, readFile, readlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { withConcurrencyLimit } from '../concurrency.js';
import { isolationRootsDir } from './paths.js';

/** The file system calls the peer rule makes; injected so tests use a fake /proc. */
export interface ProcFs {
  readFile: (path: string) => Promise<string>;
  readdir: (path: string) => Promise<string[]>;
  readlink: (path: string) => Promise<string>;
  unlink: (path: string) => Promise<void>;
  /** `<home>/isolation/roots`. */
  rootsDir: () => string;
  /** `/proc`. */
  procRoot: string;
}

export const realProcFs: ProcFs = {
  readFile: (path) => readFile(path, 'utf8'),
  readdir: (path) => readdir(path),
  readlink: (path) => readlink(path),
  unlink: (path) => unlink(path),
  rootsDir: isolationRootsDir,
  procRoot: '/proc',
};

export interface IsolationRoot {
  agentId: string;
  pid: number;
  startTime: string;
}

/** Field 22 (starttime) of a /proc/<pid>/stat line: the 20th field after the last `)`. */
export function procStartTime(stat: string): string | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  return stat.slice(close + 1).trim().split(/\s+/)[19] ?? null;
}

/** The registered roots whose process still runs with the recorded start time; stale files are deleted. */
export async function readLiveRoots(fs: ProcFs = realProcFs): Promise<IsolationRoot[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(fs.rootsDir());
  } catch {
    return [];
  }
  const roots: IsolationRoot[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const file = join(fs.rootsDir(), entry);
    let record: { pid?: unknown; startTime?: unknown } | null = null;
    try {
      record = JSON.parse(await fs.readFile(file)) as { pid?: unknown; startTime?: unknown };
    } catch {
      record = null;
    }
    const pid = typeof record?.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : null;
    const startTime = record?.startTime === undefined || record.startTime === null ? null : String(record.startTime);
    let live = false;
    if (pid !== null && startTime !== null) {
      try {
        live = procStartTime(await fs.readFile(join(fs.procRoot, String(pid), 'stat'))) === startTime;
      } catch {
        live = false;
      }
    }
    if (!live) {
      await fs.unlink(file).catch(() => undefined);
      continue;
    }
    roots.push({ agentId: entry.slice(0, -'.json'.length), pid: pid!, startTime: startTime! });
  }
  return roots;
}

/** Every pid in the trees rooted at `rootPids` (the roots included), through /proc/<pid>/task/<tid>/children. */
export async function descendantPids(rootPids: readonly number[], fs: ProcFs = realProcFs): Promise<Set<number>> {
  const seen = new Set<number>();
  const queue = [...rootPids];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    let tids: string[];
    try {
      tids = await fs.readdir(join(fs.procRoot, String(pid), 'task'));
    } catch {
      continue;
    }
    for (const tid of tids) {
      const children = await fs.readFile(join(fs.procRoot, String(pid), 'task', tid, 'children')).catch(() => '');
      for (const child of children.trim().split(/\s+/)) {
        const childPid = Number(child);
        if (Number.isInteger(childPid) && childPid > 0 && !seen.has(childPid)) queue.push(childPid);
      }
    }
  }
  return seen;
}

/** PAN-6136 D-8: the most /proc fd reads one scan has in flight, so the 4-thread libuv pool keeps free threads. */
export const PROC_SCAN_CONCURRENCY = 2;

const SOCKET_LINK = /^socket:\[(\d+)\]$/;

/** The socket inodes (`N` of `socket:[N]`) that any pid in `pids` holds an fd for; a pid that exits meanwhile holds nothing. */
export async function socketInodesHeldBy(pids: Iterable<number>, fs: ProcFs = realProcFs, limit = PROC_SCAN_CONCURRENCY): Promise<Set<string>> {
  // Every task catches its own error: withConcurrencyLimit rejects the whole batch on the first rejection.
  const fdPaths = (await withConcurrencyLimit([...pids].map((pid) => async () => {
    const fdDir = join(fs.procRoot, String(pid), 'fd');
    const fds = await fs.readdir(fdDir).catch(() => [] as string[]);
    return fds.map((fd) => join(fdDir, fd));
  }), limit)).flat();
  const links = await withConcurrencyLimit(fdPaths.map((path) => () => fs.readlink(path).catch(() => '')), limit);
  const inodes = new Set<string>();
  for (const link of links) {
    const match = SOCKET_LINK.exec(link);
    if (match) inodes.add(match[1]!);
  }
  return inodes;
}

/** True when some pid in `pids` holds `socket:[inode]`. Removed by WI-4 with its only caller. */
export async function pidsHoldSocket(pids: Iterable<number>, inode: string, fs: ProcFs = realProcFs): Promise<boolean> {
  return (await socketInodesHeldBy(pids, fs)).has(inode);
}
