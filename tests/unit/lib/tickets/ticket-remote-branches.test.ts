import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetHeldRemoteBranchesForTests, parseLsRemoteHeads, readHeldRemoteBranches, readRemoteBranches,
  REMOTE_BRANCHES_HOLD_MS, type GitExec,
} from '../../../../src/lib/tickets/ticket-remote-branches.js';

const MAIN_REF = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/main\n';

describe('parseLsRemoteHeads', () => {
  it('returns the branch names from refs/heads lines, sorted, skipping malformed and refs/tags lines', () => {
    const stdout = [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/zebra',
      'not-a-sha\trefs/heads/malformed',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v1.0.0',
      'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/apple',
      '',
    ].join('\n');

    expect(parseLsRemoteHeads(stdout)).toEqual(['apple', 'zebra']);
  });

  it('preserves a trailing NBSP and an embedded U+2028 in a branch name, and strips only a CRLF line ending', () => {
    const stdout = [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/feature/ABC-123\u00A0',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/feature/split\u2028branch',
      'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/windows-style\r',
    ].join('\n');

    expect(parseLsRemoteHeads(stdout)).toEqual(['feature/ABC-123\u00A0', 'feature/split\u2028branch', 'windows-style']);
  });
});

describe('readRemoteBranches', () => {
  it('passes ls-remote --heads origin with the repo path and timeout to the exec', async () => {
    const exec: GitExec = vi.fn().mockResolvedValue({
      stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/main\n',
    });

    const branches = await readRemoteBranches('/repo/path', 5000, exec);

    expect(exec).toHaveBeenCalledWith(['ls-remote', '--heads', 'origin'], { cwd: '/repo/path', timeout: 5000 });
    expect(branches).toEqual(['main']);
  });

  it('rejects with the same error when the exec rejects', async () => {
    const failure = new Error('git exited with code 128');
    const exec: GitExec = vi.fn().mockRejectedValue(failure);

    await expect(readRemoteBranches('/repo/path', 5000, exec)).rejects.toBe(failure);
  });
});

describe('readHeldRemoteBranches', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    _resetHeldRemoteBranchesForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The answer is held back by a gate made here: the read may do other work before it calls `exec`.
  it('reads a repository once in 5 minutes, also for callers at the same time', async () => {
    let release: (value: { stdout: string }) => void = () => {};
    const gate = new Promise<{ stdout: string }>((resolve) => { release = resolve; });
    const exec = vi.fn<GitExec>(() => gate);

    const first = readHeldRemoteBranches('/repo/one', 5000, exec);
    const second = readHeldRemoteBranches('/repo/one', 5000, exec);
    release({ stdout: MAIN_REF });
    expect(await first).toEqual(['main']);
    expect(await second).toEqual(['main']);
    expect(exec).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REMOTE_BRANCHES_HOLD_MS - 1);
    expect(await readHeldRemoteBranches('/repo/one', 5000, exec)).toEqual(['main']);
    expect(exec).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await readHeldRemoteBranches('/repo/one', 5000, exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(REMOTE_BRANCHES_HOLD_MS).toBe(5 * 60_000);
  });

  it('reads again after a failure', async () => {
    const exec = vi.fn<GitExec>()
      .mockRejectedValueOnce(new Error('git exited with code 128'))
      .mockResolvedValue({ stdout: MAIN_REF });

    await expect(readHeldRemoteBranches('/repo/two', 5000, exec)).rejects.toThrow('code 128');
    expect(await readHeldRemoteBranches('/repo/two', 5000, exec)).toEqual(['main']);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('gives the read 20 s whatever time the caller has left', async () => {
    const exec = vi.fn<GitExec>().mockResolvedValue({ stdout: MAIN_REF });

    const hurried = readHeldRemoteBranches('/repo/three', 1000, exec);
    const patient = readHeldRemoteBranches('/repo/three', 19_000, exec);

    expect(await hurried).toEqual(['main']);
    expect(await patient).toEqual(['main']);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(['ls-remote', '--heads', 'origin'], { cwd: '/repo/three', timeout: 20_000 });
  });
});
