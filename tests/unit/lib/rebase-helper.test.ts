import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergeSet } from '../../../src/lib/merge-set.js';

const execMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const kCustom = Symbol.for('nodejs.util.promisify.custom');

  function exec(command: string, optionsOrCallback: any, maybeCallback?: any) {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    execMock(command, typeof optionsOrCallback === 'object' ? optionsOrCallback : undefined)
      .then(({ stdout = '', stderr = '' }) => callback(null, stdout, stderr))
      .catch((error: any) => callback(error, error.stdout || '', error.stderr || ''));
  }

  (exec as any)[kCustom] = execMock;
  // PAN-5702: file names go through execFile as argv; the mock sees the same joined command.
  function execFile(file: string, args: string[], options: any, callback: any) {
    exec([file, ...args].join(' '), options, callback);
  }
  (execFile as any)[kCustom] = (file: string, args: string[], options?: any) => execMock([file, ...args].join(' '), options);
  return { ...actual, exec, execFile };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(() => true) };
});

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rebaseAndPushRepos } from '../../../src/lib/rebase-helper.js';

/** PAN-5754: the rebase state the helper reads lives in a real temp dir; it appears when the rebase stops. */
let stateRoot: string;

function rebaseStateAnswer(command: string): { stdout: string; stderr: string } | null {
  const match = /^git rev-parse --path-format=absolute --git-path (rebase-merge|rebase-apply)$/.exec(command);
  if (match) return { stdout: `${join(stateRoot, match[1]!)}\n`, stderr: '' };
  // PAN-6747: the index listing the trusted environment reads; this repository has no submodule.
  if (command === 'git ls-files -s -z') return { stdout: '', stderr: '' };
  // PAN-6850: the shared git dir, asked of the registered checkout.
  if (command === 'git rev-parse --path-format=absolute --git-common-dir') return { stdout: '/projects/mind-your-now/api/.git\n', stderr: '' };
  return null;
}

/** The state `git rebase origin/main` leaves when it stops on a conflict. */
function stopOwnRebase(): void {
  mkdirSync(join(stateRoot, 'rebase-merge'), { recursive: true });
  writeFileSync(join(stateRoot, 'rebase-merge', 'onto'), 'target-head\n');
  writeFileSync(join(stateRoot, 'rebase-merge', 'orig-head'), 'feature-sha\n');
  writeFileSync(join(stateRoot, 'rebase-merge', 'git-rebase-todo'), 'pick abc1234 change\n# comment\n');
}

const mergeSet: MergeSet = {
  issueId: 'MIN-882',
  projectKey: 'mind-your-now',
  projectPath: '/projects/mind-your-now',
  workspaceType: 'polyrepo',
  status: 'ready',
  createdAt: '2026-07-20T00:00:00.000Z',
  updatedAt: '2026-07-20T00:00:00.000Z',
  repos: [{
    repoKey: 'api',
    repoPath: '/projects/mind-your-now/api',
    forge: 'gitlab',
    sourceBranch: 'feature/min-882',
    targetBranch: 'main',
    reviewStatus: 'passed',
    testStatus: 'passed',
    rebaseStatus: 'pending',
    verificationStatus: 'pending',
    mergeStatus: 'ready',
    mergeOrder: 0,
    required: true,
  }],
};

beforeEach(() => {
  vi.clearAllMocks();
  stateRoot = mkdtempSync(join(tmpdir(), 'pan-rebase-state-'));
  execMock.mockImplementation(async (command: string) => {
    const state = rebaseStateAnswer(command);
    if (state) return state;
    if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
    if (command === 'git merge-base HEAD origin/main') return { stdout: 'base-sha\n', stderr: '' };
    if (command === 'git rev-parse origin/main') return { stdout: 'base-sha\n', stderr: '' };
    if (command === 'git rev-parse origin/feature/min-882') return { stdout: 'feature-sha\n', stderr: '' };
    if (command === 'git rev-parse HEAD') return { stdout: 'feature-sha\n', stderr: '' };
    if (command.startsWith('git push')) throw new Error(`unexpected push: ${command}`);
    throw new Error(`unexpected command: ${command}`);
  });
});

/** PAN-6692: the git dir found from the registered checkout (real resolution: rebase-helper-state.test.ts). */
const TRUSTED_GIT_DIR = '/projects/mind-your-now/api/.git/worktrees/feature-min-882';
const resolveGitDir = vi.fn(async (_dir: string, _sourceRepoPath: string) => TRUSTED_GIT_DIR);
const deps = { resolveGitDir };

function optionsFor(command: string): Record<string, any> {
  const call = execMock.mock.calls.find(([calledCommand]) => calledCommand === command);
  expect(call, `expected execAsync call for ${command}`).toBeDefined();
  return call![1];
}

describe('rebaseAndPushRepos', () => {
  it('does not push when an up-to-date branch is already published', async () => {
    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result).toEqual({
      success: true,
      results: [{ repoKey: 'api', outcome: 'already-current' }],
    });
    expect(execMock.mock.calls.map(([command]) => command)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^git push/)]),
    );
  });

  it('uses a plain push for an unpublished commit on an up-to-date branch', async () => {
    execMock.mockImplementation(async (command: string) => {
      const state = rebaseStateAnswer(command);
      if (state) return state;
      if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
      if (command === 'git merge-base HEAD origin/main') return { stdout: 'base-sha\n', stderr: '' };
      if (command === 'git rev-parse origin/main') return { stdout: 'base-sha\n', stderr: '' };
      if (command === 'git rev-parse origin/feature/min-882') return { stdout: 'remote-sha\n', stderr: '' };
      if (command === 'git rev-parse HEAD') return { stdout: 'local-sha\n', stderr: '' };
      if (command === 'git merge-base --is-ancestor remote-sha local-sha') return { stdout: '', stderr: '' };
      if (command === 'git push origin HEAD:refs/heads/feature/min-882') return { stdout: '', stderr: '' };
      throw new Error(`unexpected command: ${command}`);
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(execMock).toHaveBeenCalledWith(
      'git push origin HEAD:refs/heads/feature/min-882',
      expect.objectContaining({ cwd: '/workspace/api' }),
    );
    expect(execMock.mock.calls.map(([command]) => command).join('\n')).not.toContain('--force');
  });

  it('uses force-with-lease when an up-to-date branch rewrote published history', async () => {
    execMock.mockImplementation(async (command: string) => {
      const state = rebaseStateAnswer(command);
      if (state) return state;
      if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
      if (command === 'git merge-base HEAD origin/main') return { stdout: 'base-sha\n', stderr: '' };
      if (command === 'git rev-parse origin/main') return { stdout: 'base-sha\n', stderr: '' };
      if (command === 'git rev-parse origin/feature/min-882') return { stdout: 'remote-sha\n', stderr: '' };
      if (command === 'git rev-parse HEAD') return { stdout: 'rebased-sha\n', stderr: '' };
      if (command === 'git merge-base --is-ancestor remote-sha rebased-sha') {
        throw Object.assign(new Error('not an ancestor'), { code: 1 });
      }
      if (command === 'git push --force-with-lease=refs/heads/feature/min-882:remote-sha origin HEAD:refs/heads/feature/min-882') {
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected command: ${command}`);
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(execMock).toHaveBeenCalledWith(
      'git push --force-with-lease=refs/heads/feature/min-882:remote-sha origin HEAD:refs/heads/feature/min-882',
      expect.objectContaining({ cwd: '/workspace/api' }),
    );
  });

  it('does not force-push when the ancestry check itself fails', async () => {
    execMock.mockImplementation(async (command: string) => {
      const state = rebaseStateAnswer(command);
      if (state) return state;
      if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
      if (command === 'git merge-base HEAD origin/main') return { stdout: 'base-sha\n', stderr: '' };
      if (command === 'git rev-parse origin/main') return { stdout: 'base-sha\n', stderr: '' };
      if (command === 'git rev-parse origin/feature/min-882') return { stdout: 'remote-sha\n', stderr: '' };
      if (command === 'git rev-parse HEAD') return { stdout: 'rebased-sha\n', stderr: '' };
      if (command === 'git merge-base --is-ancestor remote-sha rebased-sha') {
        throw Object.assign(new Error('repository unavailable'), { code: 128 });
      }
      throw new Error(`unexpected command: ${command}`);
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result).toEqual({
      success: false,
      firstFailure: {
        repoKey: 'api',
        outcome: 'error',
        message: 'Failed to compare feature history: repository unavailable',
      },
      results: [{
        repoKey: 'api',
        outcome: 'error',
        message: 'Failed to compare feature history: repository unavailable',
      }],
    });
    expect(execMock.mock.calls.map(([command]) => command).join('\n')).not.toContain('git push');
  });

  it('sets the pan git-op sentinel alongside GIT_EDITOR for rebase', async () => {
    execMock.mockImplementation(async (command: string) => {
      const state = rebaseStateAnswer(command);
      if (state) return state;
      if (command === 'git rev-parse HEAD') return { stdout: 'feature-sha\n', stderr: '' };
      if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
      if (command === 'git merge-base HEAD origin/main') return { stdout: 'old-base\n', stderr: '' };
      if (command === 'git rev-parse origin/main') return { stdout: 'target-head\n', stderr: '' };
      if (command === 'git rebase origin/main') return { stdout: '', stderr: '' };
      if (command.startsWith('git push')) return { stdout: '', stderr: '' };
      throw new Error(`unexpected command: ${command}`);
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(optionsFor('git rebase origin/main').env).toEqual(expect.objectContaining({
      GIT_EDITOR: 'true',
      OVERDECK_PAN_GIT_OP: '1',
    }));
  });

  it('sets the pan git-op sentinel alongside GIT_EDITOR for rebase --continue', async () => {
    execMock.mockImplementation(async (command: string) => {
      const state = rebaseStateAnswer(command);
      if (state) return state;
      if (command === 'git rev-parse HEAD') return { stdout: 'feature-sha\n', stderr: '' };
      if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
      if (command === 'git merge-base HEAD origin/main') return { stdout: 'old-base\n', stderr: '' };
      if (command === 'git rev-parse origin/main') return { stdout: 'target-head\n', stderr: '' };
      if (command === 'git rebase origin/main') {
        stopOwnRebase();
        throw new Error('conflict');
      }
      if (command === 'git status --porcelain') return { stdout: 'UU .pan/continue.json\n', stderr: '' };
      if (command.startsWith('git checkout --theirs') || command.startsWith('git add ')) return { stdout: '', stderr: '' };
      if (command === 'git rebase --continue') return { stdout: '', stderr: '' };
      if (command.startsWith('git push')) return { stdout: '', stderr: '' };
      throw new Error(`unexpected command: ${command}`);
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(optionsFor('git rebase --continue').env).toEqual(expect.objectContaining({
      GIT_EDITOR: 'true',
      OVERDECK_PAN_GIT_OP: '1',
    }));
  });

  it('sets the pan git-op sentinel for rebase abort and merge fallback', async () => {
    execMock.mockImplementation(async (command: string) => {
      const state = rebaseStateAnswer(command);
      if (state) return state;
      if (command === 'git rev-parse HEAD') return { stdout: 'feature-sha\n', stderr: '' };
      if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
      if (command === 'git merge-base HEAD origin/main') return { stdout: 'old-base\n', stderr: '' };
      if (command === 'git rev-parse origin/main') return { stdout: 'target-head\n', stderr: '' };
      if (command === 'git rebase origin/main') throw new Error('conflict');
      if (command === 'git status --porcelain') return { stdout: 'UU src/index.ts\n', stderr: '' };
      if (command === 'git rebase --abort' || command === 'git merge origin/main') return { stdout: '', stderr: '' };
      if (command.startsWith('git push')) return { stdout: '', stderr: '' };
      throw new Error(`unexpected command: ${command}`);
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(optionsFor('git rebase --abort').env).toEqual(expect.objectContaining({
      OVERDECK_PAN_GIT_OP: '1',
    }));
    expect(optionsFor('git merge origin/main').env).toEqual(expect.objectContaining({
      OVERDECK_PAN_GIT_OP: '1',
    }));
  });

  it('runs every git command through the registered git dir, never the workspace .git file (PAN-6692)', async () => {
    execMock.mockImplementation(async (command: string) => {
      const state = rebaseStateAnswer(command);
      if (state) return state;
      if (command === 'git rev-parse HEAD') return { stdout: 'feature-sha\n', stderr: '' };
      if (command.startsWith('git fetch origin')) return { stdout: '', stderr: '' };
      if (command === 'git merge-base HEAD origin/main') return { stdout: 'old-base\n', stderr: '' };
      if (command === 'git rev-parse origin/main') return { stdout: 'target-head\n', stderr: '' };
      if (command === 'git rebase origin/main') {
        stopOwnRebase();
        throw new Error('conflict');
      }
      if (command === 'git status --porcelain') return { stdout: 'UU .pan/continue.json\n', stderr: '' };
      if (command.startsWith('git checkout --theirs') || command.startsWith('git add ')) return { stdout: '', stderr: '' };
      if (command === 'git rebase --continue') return { stdout: '', stderr: '' };
      if (command.startsWith('git push')) return { stdout: '', stderr: '' };
      throw new Error(`unexpected command: ${command}`);
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(resolveGitDir).toHaveBeenCalledWith('/workspace/api', '/projects/mind-your-now/api');
    // The registered checkout's own git dir (PAN-6850) and config (PAN-6847), which the agent cannot write.
    const inCheckout = execMock.mock.calls.filter(([, options]) => options?.cwd === '/projects/mind-your-now/api');
    expect(inCheckout.map(([command]) => command)).toEqual([
      'git rev-parse --path-format=absolute --git-common-dir',
      expect.stringMatching(/^git config --get-regexp /),
    ]);
    const inWorkspace = execMock.mock.calls.filter((call) => !inCheckout.includes(call));
    expect(inWorkspace.length).toBeGreaterThan(5);
    for (const [command, options] of inWorkspace) {
      expect(options?.env, command).toEqual(expect.objectContaining({
        GIT_DIR: TRUSTED_GIT_DIR, GIT_WORK_TREE: '/workspace/api', GIT_COMMON_DIR: '/projects/mind-your-now/api/.git',
      }));
    }
  });

  it('refuses a repo whose git dir cannot be found from the registered checkout, and runs no git (PAN-6692)', async () => {
    resolveGitDir.mockRejectedValueOnce(new Error('/workspace/api is not a worktree of /projects/mind-your-now/api'));

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(false);
    expect(result.firstFailure).toEqual(expect.objectContaining({ repoKey: 'api', outcome: 'error' }));
    expect(result.firstFailure?.message).toMatch(/is not a worktree of/);
    expect(execMock).not.toHaveBeenCalled();
  });
});
