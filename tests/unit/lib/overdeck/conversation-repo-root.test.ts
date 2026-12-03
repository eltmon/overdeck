/**
 * PAN-5812 WI-1: repoRootForDir answers from a 60 s process-wide memo, shares
 * one in-flight read between concurrent callers, caches "not a repository"
 * (null), and runs git directly with execFile (no shell).
 *
 * The spawn ledger is installed in vi.hoisted, before the subject loads, so it
 * sees the module's captured promisify(execFile). Git runs isolated from the
 * session running the tests: the git-guard PATH segments are dropped and the
 * agent/conversation ids deleted. Only Date is faked, so the TTL is driven by
 * the fake clock while git's real I/O runs normally.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const saved = {
    OVERDECK_HOME: process.env.OVERDECK_HOME,
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  const overdeckHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-5812-repo-root-home-'));
  process.env.OVERDECK_HOME = overdeckHome;
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  const ledger = (await import('../../../helpers/spawn-budget.js')).installSpawnLedger();
  return { saved, overdeckHome, ledger };
});
const { ledger } = isolated;

import { __resetRepoRootCacheForTests, repoRootForDir } from '../../../../src/lib/overdeck/conversation-diffs.js';

let root: string;
let repo: string;
let outside: string;
let savedCeiling: string | undefined;

function restoreEnv(name: keyof typeof isolated.saved): void {
  const value = isolated.saved[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5812-repo-root-')));
  repo = join(root, 'repo');
  outside = join(root, 'outside');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(outside);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  // Stop git's upward search at `root`, so `outside` is never inside a
  // repository even when the temp dir sits under one.
  savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = root;
});

afterAll(() => {
  ledger.restore();
  if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  rmSync(root, { recursive: true, force: true });
  rmSync(isolated.overdeckHome, { recursive: true, force: true });
  restoreEnv('OVERDECK_HOME');
  restoreEnv('PATH');
  restoreEnv('OVERDECK_AGENT_ID');
  restoreEnv('OVERDECK_CONVERSATION');
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  __resetRepoRootCacheForTests();
  ledger.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('repoRootForDir memo (PAN-5812)', () => {
  it('spawns git once, with no shell, for two calls within 60 s (ac1)', async () => {
    const first = await repoRootForDir(join(repo, 'src'));
    vi.advanceTimersByTime(59_000);
    const second = await repoRootForDir(join(repo, 'src'));

    expect(first).toBe(repo);
    expect(second).toBe(repo);
    expect(ledger.count({ programs: ['git'] })).toBe(1);
    expect(ledger.count({ programs: ['sh'] })).toBe(0);
    expect(ledger.count()).toBe(1);
  });

  it('reads again once the 60 s window has passed (ac2)', async () => {
    expect(await repoRootForDir(repo)).toBe(repo);
    expect(ledger.count({ programs: ['git'] })).toBe(1);

    vi.advanceTimersByTime(60_001);
    expect(await repoRootForDir(repo)).toBe(repo);
    expect(ledger.count({ programs: ['git'] })).toBe(2);
  });

  it('caches null for a directory outside any repository (ac3)', async () => {
    expect(await repoRootForDir(outside)).toBeNull();
    expect(await repoRootForDir(outside)).toBeNull();
    expect(ledger.count()).toBe(1);
  });

  it('shares one read between concurrent callers (ac4)', async () => {
    const [a, b] = await Promise.all([repoRootForDir(repo), repoRootForDir(repo)]);
    expect(a).toBe(repo);
    expect(b).toBe(repo);
    expect(ledger.count()).toBe(1);
  });
});
