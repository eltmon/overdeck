import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileAsyncMock } = vi.hoisted(() => ({
  execFileAsyncMock: vi.fn(),
}));

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:util', () => ({ promisify: () => execFileAsyncMock }));

import { configureFeatureBranchUpstream } from '../../../../src/lib/workspaces/feature-branch-upstream.js';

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
});
