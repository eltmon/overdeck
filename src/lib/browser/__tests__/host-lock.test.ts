import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireHostLock, defaultHostLockDeps, ORPHAN_KILL_GRACE_MS, parsePsOutput, releaseHostLock, type HostLockDeps } from '../host-lock.js';

const PROFILES = '/home/me/.overdeck/browser/profiles';
const LOCK = '/home/me/.overdeck/browser/host.lock';

function harness(options: {
  lock?: string | null;
  alive?: number[];
  processes?: Array<{ pid: number; args: string }>;
  platform?: NodeJS.Platform;
}) {
  const files = new Map<string, string>();
  if (options.lock) files.set(LOCK, options.lock);
  const alive = new Set(options.alive ?? []);
  const kill = vi.fn((pid: number, signal: NodeJS.Signals) => {
    if (signal === 'SIGKILL') alive.delete(pid);
  });
  const deps: HostLockDeps = {
    lockPath: LOCK,
    profilesDir: PROFILES,
    pid: 100,
    platform: options.platform ?? 'linux',
    now: () => new Date('2026-12-05T00:00:00.000Z'),
    readLock: async (path) => {
      const text = files.get(path);
      if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return text;
    },
    writeLock: async (path, text) => {
      files.set(path, text);
    },
    removeLock: async (path) => {
      files.delete(path);
    },
    isAlive: (pid) => alive.has(pid),
    listProcesses: async () => options.processes ?? [],
    kill,
  };
  return { deps, files, kill, alive };
}

describe('host lock (PAN-6037, D-10)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses with profile_in_use when another live process holds the lock, and kills nothing', async () => {
    const { deps, kill, files } = harness({
      lock: JSON.stringify({ pid: 200, startedAt: 'x' }),
      alive: [200, 300],
      processes: [{ pid: 300, args: `chrome --user-data-dir=${PROFILES}/default` }],
    });
    const failure = await acquireHostLock(deps);
    expect(failure).toMatchObject({ ok: false, reason: 'profile_in_use' });
    expect(failure?.message).toContain('pid 200');
    expect(kill).toHaveBeenCalledTimes(0);
    expect(files.get(LOCK)).toBe(JSON.stringify({ pid: 200, startedAt: 'x' }));
  });

  it('reaps Chromium left on the profile by a dead server, then takes the lock', async () => {
    const { deps, kill, files } = harness({
      lock: JSON.stringify({ pid: 200, startedAt: 'x' }),
      alive: [300, 301],
      processes: [
        { pid: 300, args: `/opt/chrome --headless --user-data-dir=${PROFILES}/default --remote-debugging-pipe` },
        { pid: 301, args: `/opt/chrome --type=renderer --user-data-dir=${PROFILES}/default` },
      ],
    });
    const acquiring = acquireHostLock(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(kill.mock.calls).toEqual([
      [300, 'SIGTERM'],
      [301, 'SIGTERM'],
    ]);
    await vi.advanceTimersByTimeAsync(ORPHAN_KILL_GRACE_MS - 1);
    expect(kill).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await acquiring).toBeNull();
    expect(kill.mock.calls.slice(2)).toEqual([
      [300, 'SIGKILL'],
      [301, 'SIGKILL'],
    ]);
    expect(JSON.parse(files.get(LOCK)!)).toEqual({ pid: 100, startedAt: '2026-12-05T00:00:00.000Z' });
  });

  it('sends no SIGKILL to an orphan that exited after SIGTERM', async () => {
    const { deps, kill, alive } = harness({
      processes: [{ pid: 300, args: `chrome --user-data-dir=${PROFILES}/default` }],
      alive: [300],
    });
    kill.mockImplementation((pid) => {
      alive.delete(pid);
    });
    const acquiring = acquireHostLock(deps);
    await vi.advanceTimersByTimeAsync(ORPHAN_KILL_GRACE_MS);
    expect(await acquiring).toBeNull();
    expect(kill.mock.calls).toEqual([[300, 'SIGTERM']]);
  });

  it('leaves processes on another user-data-dir alone', async () => {
    const { deps, kill } = harness({
      lock: 'not json',
      alive: [300, 301],
      processes: [
        { pid: 300, args: '/opt/google/chrome --user-data-dir=/home/me/.config/google-chrome' },
        { pid: 301, args: `chrome --user-data-dir=${PROFILES}-other/default` },
      ],
    });
    const acquiring = acquireHostLock(deps);
    await vi.advanceTimersByTimeAsync(ORPHAN_KILL_GRACE_MS);
    expect(await acquiring).toBeNull();
    expect(kill).not.toHaveBeenCalled();
  });

  it('skips reaping on Windows', async () => {
    const { deps, kill } = harness({
      platform: 'win32',
      alive: [300],
      processes: [{ pid: 300, args: `chrome --user-data-dir=${PROFILES}/default` }],
    });
    expect(await acquireHostLock(deps)).toBeNull();
    expect(kill).not.toHaveBeenCalled();
  });

  it('releases only its own lock', async () => {
    const mine = harness({ lock: JSON.stringify({ pid: 100, startedAt: 'x' }) });
    await releaseHostLock(mine.deps);
    expect(mine.files.has(LOCK)).toBe(false);
    const theirs = harness({ lock: JSON.stringify({ pid: 200, startedAt: 'x' }) });
    await releaseHostLock(theirs.deps);
    expect(theirs.files.has(LOCK)).toBe(true);
  });

  it('parses ps output', () => {
    expect(parsePsOutput('  12 /bin/chrome --a\n345 node x\n\n')).toEqual([
      { pid: 12, args: '/bin/chrome --a' },
      { pid: 345, args: 'node x' },
    ]);
  });

  it('creates the browser directory readable only by its owner', async () => {
    vi.useRealTimers();
    const root = mkdtempSync(join(tmpdir(), 'pan-6037-lock-mode-'));
    try {
      const browserDir = join(root, 'browser');
      const deps = defaultHostLockDeps({ lockPath: join(browserDir, 'host.lock'), profilesDir: join(browserDir, 'profiles') });
      await deps.writeLock(deps.lockPath, '{}');
      expect(statSync(browserDir).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

