import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ git: 0 }));
function countingChildProcess(actual: typeof import('node:child_process')) {
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const original = actual.execFile as unknown as ((...a: unknown[]) => unknown) & Record<symbol, (...a: unknown[]) => unknown>;
  const execFile = ((...args: unknown[]) => {
    if (args[0] === 'git') spawned.git += 1;
    return original(...args);
  }) as unknown as Record<symbol, unknown>;
  // promisify(execFile) resolves to { stdout, stderr } only through Node's custom promisify; keep it and count there too.
  execFile[custom] = (...args: unknown[]) => {
    if (args[0] === 'git') spawned.git += 1;
    return original[custom]!(...args);
  };
  return { ...actual, execFile: execFile as unknown as typeof actual.execFile };
}
vi.mock('node:child_process', async (importOriginal) => countingChildProcess(await importOriginal<typeof import('node:child_process')>()));
vi.mock('child_process', async (importOriginal) => countingChildProcess(await importOriginal<typeof import('node:child_process')>()));

import {
  captureRewindSnapshot,
  checkpointForUserRow,
  deleteRewindSnapshots,
  formatRewindSnapshotId,
  parseRewindSnapshotId,
  pruneRewindSnapshots,
  REWIND_CAPTURE_BUDGET_MS,
  resetRewindSnapshotTargetCache,
} from '../../../../src/lib/conversations/rewind-snapshots.js';
import { eventually } from '../../../helpers/eventually.js';

const SESSION = 'conv-rewind-test';
let dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function tempRepo(): string {
  const dir = tempDir('pan-rewind-snap-');
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function snapshotRefs(cwd: string): string[] {
  return git(cwd, 'for-each-ref', '--format=%(refname)', `refs/pan/turn/${SESSION}/`).split('\n').filter(Boolean);
}

const noProjects = async () => [];

beforeEach(() => {
  resetRewindSnapshotTargetCache();
  spawned.git = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe('rewind snapshot ids (PAN-5852 D-12)', () => {
  it('formats and parses snapshot and safety ids', () => {
    const id = formatRewindSnapshotId(1_764_000_000_000, 'abcdef012345', 'a1b2');
    expect(id).toBe('rw-1764000000000-abcdef012345-a1b2');
    expect(parseRewindSnapshotId(id)).toEqual({ capturedAtMs: 1_764_000_000_000, head12: 'abcdef012345', safety: false });
    const safety = formatRewindSnapshotId(5, 'nohead', 'zz09', true);
    expect(safety).toBe('rw-pre-5-nohead-zz09');
    expect(parseRewindSnapshotId(safety)).toEqual({ capturedAtMs: 5, head12: 'nohead', safety: true });
  });

  it('rejects ids that are not rewind snapshots', () => {
    expect(parseRewindSnapshotId('turn-12')).toBeNull();
    expect(parseRewindSnapshotId('rw-x-abcdef012345-a1b2')).toBeNull();
    expect(parseRewindSnapshotId('rw-1-abc-a1b2')).toBeNull();
  });
});

describe('checkpointForUserRow (PAN-5852 D-13)', () => {
  const id = (ms: number, safety = false) => formatRewindSnapshotId(ms, 'abcdef012345', 'aaaa', safety);

  it('picks the latest non-safety id inside (windowStart, rowCreatedAt]', () => {
    const ids = [id(100), id(150), id(200), id(201), id(180, true)];
    expect(checkpointForUserRow(ids, 100, 200)).toBe(id(200));
    expect(checkpointForUserRow(ids, 150, 199)).toBeNull();
  });

  it('ignores ids outside the window and safety ids', () => {
    expect(checkpointForUserRow([id(50), id(250), id(150, true)], 100, 200)).toBeNull();
  });

  it('accepts a null window start for the first user row', () => {
    expect(checkpointForUserRow([id(1), id(20)], null, 30)).toBe(id(20));
  });
});

describe('captureRewindSnapshot (PAN-5852 FR-6)', () => {
  it('captures a ref named with the capture time and HEAD prefix in a git repo', async () => {
    const repo = tempRepo();
    const head = git(repo, 'rev-parse', 'HEAD');
    const id = await captureRewindSnapshot({ tmuxSession: SESSION, cwd: repo }, {}, { listProjects: noProjects, now: () => 1234 });
    expect(id).toMatch(new RegExp(`^rw-1234-${head.slice(0, 12)}-[0-9a-z]{4}$`));
    expect(snapshotRefs(repo)).toEqual([`refs/pan/turn/${SESSION}/${id}`]);
  });

  it('returns null and spawns no git process for a non-git cwd', async () => {
    const plain = tempDir('pan-rewind-plain-');
    const id = await captureRewindSnapshot({ tmuxSession: SESSION, cwd: plain }, {}, { listProjects: noProjects });
    expect(id).toBeNull();
    expect(spawned.git).toBe(0);
  });

  it('returns null and spawns no git process for a primary checkout', async () => {
    const repo = tempRepo();
    spawned.git = 0;
    const id = await captureRewindSnapshot({ tmuxSession: SESSION, cwd: repo }, {}, {
      listProjects: async () => [{ key: 'proj', config: { path: repo } }],
    });
    expect(id).toBeNull();
    expect(spawned.git).toBe(0);
    expect(snapshotRefs(repo)).toEqual([]);
  });

  it('returns null once the 5 s budget runs out on a capture that never resolves', async () => {
    const repo = tempRepo();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startedAt = Date.now();
    let settledAt: number | null = null;
    const pending = captureRewindSnapshot({ tmuxSession: SESSION, cwd: repo }, {}, {
      isSnapshotTarget: async () => {
        for (let turn = 0; turn < 10_000; turn += 1) await new Promise((resolve) => setImmediate(resolve));
        return true;
      },
      captureCheckpoint: () => Effect.never,
    }).then((value) => { settledAt = Date.now(); return value; });
    // HEAD is read with a real git process before the budget timer starts, so drive the clock until the capture settles.
    await eventually(() => expect(settledAt).not.toBeNull(), { intervalMs: REWIND_CAPTURE_BUDGET_MS });
    await expect(pending).resolves.toBeNull();
    expect(settledAt! - startedAt).toBeGreaterThanOrEqual(REWIND_CAPTURE_BUDGET_MS);
    expect(warn.mock.calls.map(([line]) => String(line))).toEqual([expect.stringContaining('skipped: it took longer than 5000 ms')]);
    warn.mockRestore();
  });

  it('returns null when the capture fails', async () => {
    const repo = tempRepo();
    const id = await captureRewindSnapshot({ tmuxSession: SESSION, cwd: repo }, {}, {
      isSnapshotTarget: async () => true,
      captureCheckpoint: () => Effect.fail(new Error('boom')),
    });
    expect(id).toBeNull();
  });
});

describe('pruneRewindSnapshots and deleteRewindSnapshots (PAN-5852 FR-9)', () => {
  function seedRefs(repo: string): void {
    const head = git(repo, 'rev-parse', 'HEAD');
    const lines: string[] = [];
    for (let i = 1; i <= 205; i += 1) lines.push(`create refs/pan/turn/${SESSION}/${formatRewindSnapshotId(i * 1000, head.slice(0, 12), 'aaaa')} ${head}`);
    for (let i = 1; i <= 3; i += 1) lines.push(`create refs/pan/turn/${SESSION}/${formatRewindSnapshotId(i, head.slice(0, 12), 'bbbb', true)} ${head}`);
    execFileSync('git', ['update-ref', '--stdin'], { cwd: repo, input: `${lines.join('\n')}\n` });
  }

  it('keeps the newest 200 snapshots and every safety snapshot', async () => {
    const repo = tempRepo();
    seedRefs(repo);
    await pruneRewindSnapshots(repo, SESSION);
    const names = snapshotRefs(repo).map((ref) => ref.slice(ref.lastIndexOf('/') + 1));
    const parsed = names.map((name) => parseRewindSnapshotId(name)!);
    expect(parsed.filter((p) => p.safety)).toHaveLength(3);
    const kept = parsed.filter((p) => !p.safety).map((p) => p.capturedAtMs).sort((a, b) => a - b);
    expect(kept).toHaveLength(200);
    expect(kept[0]).toBe(6_000);
    expect(kept[kept.length - 1]).toBe(205_000);
  });

  it('deletes every rewind snapshot of the conversation', async () => {
    const repo = tempRepo();
    seedRefs(repo);
    await deleteRewindSnapshots(repo, SESSION);
    expect(snapshotRefs(repo)).toEqual([]);
  });

  it('is a no-op in a non-git cwd', async () => {
    const plain = tempDir('pan-rewind-plain-');
    await expect(deleteRewindSnapshots(plain, SESSION)).resolves.toBeUndefined();
    await expect(pruneRewindSnapshots(plain, SESSION)).resolves.toBeUndefined();
    expect(spawned.git).toBe(0);
  });
});
