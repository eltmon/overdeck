import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createWorktree } from '../../../../src/lib/workspace-manager/worktree-ops.js';
import { holdRefLock } from '../../../helpers/held-ref-lock.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function configureIdentity(cwd: string): void {
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'user.name', 'Test User');
}

describe('createWorktree fetches the feature branch (PAN-4605)', () => {
  let tempDir: string;
  let origin: string;
  let cloneA: string;
  let cloneB: string;
  let previousGlobalConfig: string | undefined;
  let previousNoSystemConfig: string | undefined;

  beforeEach(() => {
    previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    previousNoSystemConfig = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    tempDir = mkdtempSync(join(tmpdir(), 'pan-4605-worktree-'));
    origin = join(tempDir, 'origin.git');
    cloneA = join(tempDir, 'clone-a');
    cloneB = join(tempDir, 'clone-b');

    git(tempDir, 'init', '--bare', '-b', 'main', origin);
    git(tempDir, 'clone', origin, cloneA);
    configureIdentity(cloneA);
    git(cloneA, 'checkout', '-b', 'main');
    writeFileSync(join(cloneA, 'README.md'), 'initial\n');
    git(cloneA, 'add', 'README.md');
    git(cloneA, 'commit', '-m', 'initial');
    git(cloneA, 'push', 'origin', 'main');

    // Clone B exists before feature/pan-1 reaches origin, so it has no
    // refs/remotes/origin/feature/pan-1 — the handoff-worktree case.
    git(tempDir, 'clone', origin, cloneB);
    configureIdentity(cloneB);

    git(cloneA, 'checkout', '-b', 'feature/pan-1');
    writeFileSync(join(cloneA, 'feature.txt'), 'feature\n');
    git(cloneA, 'add', 'feature.txt');
    git(cloneA, 'commit', '-m', 'feature work');
    git(cloneA, 'push', 'origin', 'feature/pan-1');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    if (previousNoSystemConfig === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystemConfig;
  });

  it('checks out an unfetched remote feature branch at its origin SHA instead of re-cutting it from main', async () => {
    const featureSha = git(cloneA, 'rev-parse', 'feature/pan-1');
    const mainSha = git(cloneA, 'rev-parse', 'main');
    expect(featureSha).not.toBe(mainSha);
    const ws = join(tempDir, 'ws');

    const result = await createWorktree(cloneB, ws, 'feature/pan-1', 'main');

    expect(result).toEqual({ success: true, message: `Created worktree at ${ws}` });
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(featureSha);
    expect(git(ws, 'config', '--get-all', 'branch.feature/pan-1.remote')).toBe('origin');
    expect(git(ws, 'config', '--get-all', 'branch.feature/pan-1.merge')).toBe('refs/heads/feature/pan-1');
  });

  it('starts at the main of the remote although another fetch holds its lock (PAN-7775)', async () => {
    git(cloneA, 'checkout', 'main');
    git(cloneA, 'commit', '--allow-empty', '-m', 'newer');
    git(cloneA, 'push', 'origin', 'main');
    const ws = join(tempDir, 'ws-locked');

    const lock = holdRefLock(join(cloneB, '.git'), 'refs/remotes/origin/main');
    try {
      await createWorktree(cloneB, ws, 'feature/pan-3', 'main');
      expect(lock.wasRefused()).toBe(true);
    } finally {
      lock.end();
    }

    expect(git(ws, 'rev-parse', 'HEAD')).toBe(git(cloneA, 'rev-parse', 'main'));
    expect(git(cloneB, 'rev-parse', 'main')).not.toBe(git(cloneA, 'rev-parse', 'main'));
  });

  it('checks out the branch of the remote although another fetch holds its lock, and does not cut it anew (PAN-7775)', async () => {
    const ws = join(tempDir, 'ws-locked');

    const lock = holdRefLock(join(cloneB, '.git'), 'refs/remotes/origin/feature/pan-1');
    try {
      await createWorktree(cloneB, ws, 'feature/pan-1', 'main');
      expect(lock.wasRefused()).toBe(true);
    } finally {
      lock.end();
    }

    expect(git(ws, 'rev-parse', 'HEAD')).toBe(git(cloneA, 'rev-parse', 'feature/pan-1'));
  });

  it('cuts a branch absent on origin from origin/main and swallows the failed fetch', async () => {
    const mainSha = git(cloneA, 'rev-parse', 'main');
    const ws = join(tempDir, 'ws-new');

    const result = await createWorktree(cloneB, ws, 'feature/pan-2', 'main');

    expect(result).toEqual({ success: true, message: `Created worktree at ${ws}` });
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(mainSha);
    expect(git(ws, 'branch', '--show-current')).toBe('feature/pan-2');
    expect(git(ws, 'config', '--get-all', 'branch.feature/pan-2.remote')).toBe('origin');
    expect(git(ws, 'config', '--get-all', 'branch.feature/pan-2.merge')).toBe('refs/heads/feature/pan-2');
    expect(() => git(ws, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow();

    git(ws, 'push');

    expect(git(origin, 'rev-parse', 'refs/heads/feature/pan-2')).toBe(mainSha);
    expect(git(ws, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/feature/pan-2');
  });
});
