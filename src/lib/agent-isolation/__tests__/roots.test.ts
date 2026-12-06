/**
 * PAN-6136 WI-3 (D-8): socketInodesHeldBy collects the socket inodes a set of pids holds, with
 * at most PROC_SCAN_CONCURRENCY /proc fd reads in flight. Uses a fake ProcFs; reads no real /proc.
 */
import { describe, expect, it } from 'vitest';

import { PROC_SCAN_CONCURRENCY, socketInodesHeldBy, type ProcFs } from '../roots.js';

const notFound = (path: string) => Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }));

/** A fake /proc whose fd links come from `links` (path → target). */
function fakeFs(links: Record<string, string>): ProcFs {
  const dirs = new Map<string, string[]>();
  for (const path of Object.keys(links)) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    dirs.set(dir, [...(dirs.get(dir) ?? []), path.slice(dir.length + 1)]);
  }
  return {
    readFile: notFound,
    readdir: (path) => (dirs.has(path) ? Promise.resolve(dirs.get(path)!) : notFound(path)),
    readlink: (path) => (path in links ? Promise.resolve(links[path]!) : notFound(path)),
    unlink: () => Promise.resolve(),
    rootsDir: () => '/home/isolation/roots',
    procRoot: '/proc',
  };
}

describe('socketInodesHeldBy', () => {
  it('returns exactly the socket inodes, ignoring other fd links', async () => {
    const fs = fakeFs({
      '/proc/100/fd/0': '/dev/null',
      '/proc/100/fd/1': 'pipe:[5]',
      '/proc/100/fd/3': 'socket:[777]',
      '/proc/200/fd/4': 'anon_inode:[eventfd]',
      '/proc/200/fd/5': 'socket:[901]',
    });
    expect(await socketInodesHeldBy([100, 200], fs)).toEqual(new Set(['777', '901']));
  });

  it('returns an empty set when every fd directory is unreadable', async () => {
    const fs: ProcFs = { ...fakeFs({}), readdir: notFound };
    expect(await socketInodesHeldBy([100, 200, 300], fs)).toEqual(new Set());
  });

  it(`never has more than ${PROC_SCAN_CONCURRENCY} fd reads in flight`, async () => {
    const links: Record<string, string> = {};
    for (let pid = 1; pid <= 20; pid++) for (let fd = 0; fd < 50; fd++) links[`/proc/${pid}/fd/${fd}`] = `socket:[${pid * 1000 + fd}]`;
    const base = fakeFs(links);
    let inFlight = 0;
    let max = 0;
    /** Counts a read as in flight until a deferred promise, resolved on a later microtask, lets it answer. */
    const tracked = <T>(read: () => Promise<T>) => async (): Promise<T> => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      try {
        return await read();
      } finally {
        inFlight--;
      }
    };
    const fs: ProcFs = {
      ...base,
      readdir: (path) => tracked(() => base.readdir(path))(),
      readlink: (path) => tracked(() => base.readlink(path))(),
    };
    const inodes = await socketInodesHeldBy(Array.from({ length: 20 }, (_, index) => index + 1), fs);
    expect(inodes.size).toBe(1000);
    expect(max).toBeGreaterThanOrEqual(1);
    expect(max).toBeLessThanOrEqual(PROC_SCAN_CONCURRENCY);
  });
});
