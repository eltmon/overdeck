import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => ({ configure: vi.fn() }));

vi.mock('../../../../src/lib/workspaces/feature-branch-upstream.js', () => ({
  configureFeatureBranchUpstream: upstream.configure,
}));

import { createWorktree } from '../../../../src/lib/workspace-manager/worktree-ops.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('createWorktree partial setup cleanup', () => {
  let repo: string;
  let target: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'create-worktree-cleanup-'));
    target = join(repo, 'workspace');
    git(repo, 'init', '--initial-branch=main');
    git(repo, 'commit', '--allow-empty', '-m', 'initial');
    upstream.configure.mockReset();
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('removes a worktree after upstream configuration fails so retry can succeed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    upstream.configure.mockRejectedValueOnce(new Error('config locked')).mockResolvedValue(undefined);

    const failed = await createWorktree(repo, target, 'feature/pan-6134', 'main');

    expect(failed).toEqual({ success: false, message: expect.stringContaining('config locked') });
    expect(existsSync(target)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(target);

    await expect(createWorktree(repo, target, 'feature/pan-6134', 'main')).resolves.toEqual({
      success: true,
      message: `Created worktree at ${target}`,
    });
    warn.mockRestore();
  });
});
