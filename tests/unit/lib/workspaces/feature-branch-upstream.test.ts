import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileAsyncMock, repoRoots } = vi.hoisted(() => ({
  execFileAsyncMock: vi.fn(),
  repoRoots: { value: [] as Array<{
    repoKey: string;
    dir: string;
    sourceBranch: string;
    targetBranch: string;
    isPolyrepo: boolean;
    degradedPolyrepo?: boolean;
  }> },
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: vi.fn(),
}));
vi.mock('node:util', () => ({ promisify: () => execFileAsyncMock }));
vi.mock('../../../../src/lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/project-repos.js')>()),
  resolveWorkspaceRepoRoots: () => repoRoots.value,
}));

import {
  configureFeatureBranchUpstream,
  repairWorkspaceFeatureBranchUpstreams,
} from '../../../../src/lib/workspaces/feature-branch-upstream.js';

const repoRoot = '/repo/worktree';
const branch = 'feature/pan-6134';
const remoteKey = `branch.${branch}.remote`;
const mergeKey = `branch.${branch}.merge`;
const expectedMerge = `refs/heads/${branch}`;

function result(stdout = ''): { stdout: string; stderr: string } {
  return { stdout, stderr: '' };
}

function lockError(): Error & { code: number; stderr: string } {
  return Object.assign(new Error('Command failed: git config'), {
    code: 255,
    stderr: 'error: could not lock config file /repo/.git/config: File exists',
  });
}

describe('configureFeatureBranchUpstream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    execFileAsyncMock.mockReset();
    repoRoots.value = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not write when both keys contain exactly the expected value', async () => {
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[2] === remoteKey) return result('origin\n');
      if (args[2] === mergeKey) return result(`${expectedMerge}\n`);
      throw new Error(`Unexpected args: ${args.join(' ')}`);
    });

    await configureFeatureBranchUpstream(repoRoot, branch);

    expect(execFileAsyncMock).toHaveBeenCalledTimes(2);
    expect(execFileAsyncMock).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['--replace-all']),
      expect.anything(),
    );
  });

  it('normalizes multiple values with --replace-all', async () => {
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[1] === '--get-all' && args[2] === remoteKey) return result('origin\nupstream\n');
      if (args[1] === '--get-all' && args[2] === mergeKey) return result(`${expectedMerge}\n`);
      return result();
    });

    await configureFeatureBranchUpstream(repoRoot, branch);

    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'git',
      ['config', '--replace-all', remoteKey, 'origin'],
      { cwd: repoRoot, encoding: 'utf-8' },
    );
  });

  it('normalizes an expected value followed by an empty config value', async () => {
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[1] === '--get-all' && args[2] === remoteKey) return result('origin\n\n');
      if (args[1] === '--get-all' && args[2] === mergeKey) return result(`${expectedMerge}\n`);
      return result();
    });

    await configureFeatureBranchUpstream(repoRoot, branch);

    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'git',
      ['config', '--replace-all', remoteKey, 'origin'],
      { cwd: repoRoot, encoding: 'utf-8' },
    );
  });

  it('retries transient config lock contention after a fake-timer delay', async () => {
    let remoteReads = 0;
    let remoteWrites = 0;
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[1] === '--get-all' && args[2] === remoteKey) {
        remoteReads += 1;
        return result('wrong\n');
      }
      if (args[1] === '--replace-all' && args[2] === remoteKey) {
        remoteWrites += 1;
        if (remoteWrites === 1) throw lockError();
        return result();
      }
      if (args[1] === '--get-all' && args[2] === mergeKey) return result(`${expectedMerge}\n`);
      throw new Error(`Unexpected args: ${args.join(' ')}`);
    });

    const configuring = configureFeatureBranchUpstream(repoRoot, branch);
    await vi.advanceTimersByTimeAsync(25);
    await configuring;

    expect(remoteReads).toBe(2);
    expect(remoteWrites).toBe(2);
  });

  it('accepts a correct value found on the re-read after lock contention', async () => {
    let remoteReads = 0;
    let remoteWrites = 0;
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[1] === '--get-all' && args[2] === remoteKey) {
        remoteReads += 1;
        return result(remoteReads === 1 ? 'wrong\n' : 'origin\n');
      }
      if (args[1] === '--replace-all' && args[2] === remoteKey) {
        remoteWrites += 1;
        throw lockError();
      }
      if (args[1] === '--get-all' && args[2] === mergeKey) return result(`${expectedMerge}\n`);
      throw new Error(`Unexpected args: ${args.join(' ')}`);
    });

    const configuring = configureFeatureBranchUpstream(repoRoot, branch);
    await vi.advanceTimersByTimeAsync(25);
    await configuring;

    expect(remoteReads).toBe(2);
    expect(remoteWrites).toBe(1);
  });

  it('returns a clear error after exhausting bounded lock retries', async () => {
    let remoteWrites = 0;
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[1] === '--get-all' && args[2] === remoteKey) return result('wrong\n');
      if (args[1] === '--get-all' && args[2] === mergeKey) return result(`${expectedMerge}\n`);
      if (args[1] === '--replace-all' && args[2] === remoteKey) {
        remoteWrites += 1;
        throw lockError();
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`);
    });

    const configuring = configureFeatureBranchUpstream(repoRoot, branch);
    const rejection = expect(configuring).rejects.toThrow(
      `Failed to configure ${remoteKey} in ${repoRoot} after 3 attempts`,
    );
    await vi.advanceTimersByTimeAsync(50);
    await rejection;

    expect(remoteWrites).toBe(3);
  });

  it('fails non-lock write errors without retrying', async () => {
    const writeError = new Error('permission denied');
    let remoteWrites = 0;
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[1] === '--get-all' && args[2] === remoteKey) return result('wrong\n');
      if (args[1] === '--get-all' && args[2] === mergeKey) return result(`${expectedMerge}\n`);
      if (args[1] === '--replace-all' && args[2] === remoteKey) {
        remoteWrites += 1;
        throw writeError;
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`);
    });

    await expect(configureFeatureBranchUpstream(repoRoot, branch)).rejects.toBe(writeError);
    expect(remoteWrites).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('identifies the repository when a confirmed branch cannot be configured', async () => {
    repoRoots.value = [{
      repoKey: 'api',
      dir: '/workspace/api',
      sourceBranch: 'feature/min-1',
      targetBranch: 'main',
      isPolyrepo: true,
    }];
    execFileAsyncMock.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'branch') return result('feature/min-1\n');
      if (args[1] === '--get-all') return result('wrong\n');
      throw new Error('permission denied');
    });

    await expect(repairWorkspaceFeatureBranchUpstreams('MIN-1', '/workspace')).rejects.toThrow(
      'Failed to repair feature upstream for api (/workspace/api): permission denied',
    );
  });

  describe('real Git workspace repair', () => {
    let scratch: string;
    let previousGlobalConfig: string | undefined;
    let previousNoSystemConfig: string | undefined;

    function git(cwd: string, ...args: string[]): string {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    }

    function createRepo(name: string, featureBranch: string): string {
      const dir = join(scratch, name);
      mkdirSync(dir);
      git(dir, 'init', '-b', 'main');
      git(dir, 'config', 'user.email', 'test@example.com');
      git(dir, 'config', 'user.name', 'Test User');
      writeFileSync(join(dir, 'README.md'), `${name}\n`);
      git(dir, 'add', 'README.md');
      git(dir, 'commit', '-m', 'initial');
      git(dir, 'switch', '-c', featureBranch);
      git(dir, 'config', `branch.${featureBranch}.remote`, 'origin');
      git(dir, 'config', `branch.${featureBranch}.merge`, 'refs/heads/main');
      return dir;
    }

    beforeEach(() => {
      vi.useRealTimers();
      scratch = mkdtempSync(join(tmpdir(), 'pan-6134-upstream-repair-'));
      previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
      previousNoSystemConfig = process.env.GIT_CONFIG_NOSYSTEM;
      process.env.GIT_CONFIG_GLOBAL = '/dev/null';
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      execFileAsyncMock.mockImplementation(async (command: string, args: string[], options: { cwd: string }) => ({
        stdout: execFileSync(command, args, {
          ...options,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
        stderr: '',
      }));
    });

    afterEach(() => {
      rmSync(scratch, { recursive: true, force: true });
      if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
      if (previousNoSystemConfig === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystemConfig;
    });

    it('repairs a monorepo feature branch that tracks main', async () => {
      const dir = createRepo('overdeck', 'feature/pan-1');
      repoRoots.value = [{
        repoKey: 'overdeck',
        dir,
        sourceBranch: 'feature/pan-1',
        targetBranch: 'main',
        isPolyrepo: false,
      }];

      await repairWorkspaceFeatureBranchUpstreams('PAN-1', dir);

      expect(git(dir, 'config', '--get-all', 'branch.feature/pan-1.remote')).toBe('origin');
      expect(git(dir, 'config', '--get-all', 'branch.feature/pan-1.merge')).toBe('refs/heads/feature/pan-1');
    });

    it('repairs differently prefixed branches in every writable polyrepo member', async () => {
      const frontend = createRepo('frontend', 'feature/min-1');
      const api = createRepo('api', 'issue/min-1');
      repoRoots.value = [
        {
          repoKey: 'fe',
          dir: frontend,
          sourceBranch: 'feature/min-1',
          targetBranch: 'main',
          isPolyrepo: true,
        },
        {
          repoKey: 'api',
          dir: api,
          sourceBranch: 'issue/min-1',
          targetBranch: 'develop',
          isPolyrepo: true,
        },
      ];

      await repairWorkspaceFeatureBranchUpstreams('MIN-1', scratch);

      expect(git(frontend, 'config', '--get-all', 'branch.feature/min-1.merge')).toBe('refs/heads/feature/min-1');
      expect(git(api, 'config', '--get-all', 'branch.issue/min-1.merge')).toBe('refs/heads/issue/min-1');
    });

    it('skips correct, detached, non-matching, degraded, missing, and non-repository roots', async () => {
      const correct = createRepo('correct', 'feature/pan-1');
      git(correct, 'config', 'branch.feature/pan-1.merge', 'refs/heads/feature/pan-1');
      const detached = createRepo('detached', 'feature/pan-1');
      git(detached, 'switch', '--detach');
      const other = createRepo('other', 'feature/pan-1');
      git(other, 'switch', 'main');
      const degraded = createRepo('degraded', 'feature/pan-1');
      const nonRepo = join(scratch, 'non-repo');
      mkdirSync(nonRepo);
      const missing = join(scratch, 'missing');
      repoRoots.value = [
        { repoKey: 'correct', dir: correct, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true },
        { repoKey: 'detached', dir: detached, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true },
        { repoKey: 'other', dir: other, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true },
        { repoKey: 'degraded', dir: degraded, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false, degradedPolyrepo: true },
        { repoKey: 'non-repo', dir: nonRepo, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true },
        { repoKey: 'missing', dir: missing, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true },
      ];

      await repairWorkspaceFeatureBranchUpstreams('PAN-1', scratch);

      expect(git(correct, 'config', '--get-all', 'branch.feature/pan-1.merge')).toBe('refs/heads/feature/pan-1');
      expect(git(detached, 'config', '--get-all', 'branch.feature/pan-1.merge')).toBe('refs/heads/main');
      expect(git(other, 'config', '--get-all', 'branch.feature/pan-1.merge')).toBe('refs/heads/main');
      expect(git(degraded, 'config', '--get-all', 'branch.feature/pan-1.merge')).toBe('refs/heads/main');
    });
  });
});
