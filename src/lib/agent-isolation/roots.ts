/**
 * PAN-5754 D-10: the isolated-launcher root registry.
 *
 * Each isolated launcher writes `<home>/isolation/roots/<agentId>.json` holding its pid and kernel
 * start time (field 22 of /proc/<pid>/stat) before it starts the harness; the launcher line is
 * `rootRegistrationLauncherLine` in `launcher-lines.ts`. `roots/` lies outside every isolated
 * agent's writable paths. An entry whose pid is gone, or whose start time differs (the pid was
 * reused), is stale: `readLiveRoots` ignores and deletes it. Async file I/O only (NFR-1).
 */
import { readdir, readFile, readlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';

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

/** True when some pid in `pids` holds a file descriptor linked to `socket:[inode]`. */
export async function pidsHoldSocket(pids: Iterable<number>, inode: string, fs: ProcFs = realProcFs): Promise<boolean> {
  const target = `socket:[${inode}]`;
  // Every pid's fd links are read at once; a process that exits meanwhile simply holds nothing.
  const holds = await Promise.all([...pids].map(async (pid) => {
    const fdDir = join(fs.procRoot, String(pid), 'fd');
    const fds = await fs.readdir(fdDir).catch(() => [] as string[]);
    const links = await Promise.all(fds.map((fd) => fs.readlink(join(fdDir, fd)).catch(() => '')));
    return links.includes(target);
  }));
  return holds.includes(true);
}
