import { describe, expect, it, vi } from 'vitest';
import { parseLsRemoteHeads, readRemoteBranches, type GitExec } from '../../../../src/lib/tickets/ticket-remote-branches.js';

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
