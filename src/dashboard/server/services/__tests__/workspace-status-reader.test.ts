import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileState = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: string[] }>,
  handler: (_file: string, _args: string[]): string | null => '',
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  function execFileStub(..._args: unknown[]): never {
    throw new Error('execFile without promisify is not expected in these tests');
  }
  (execFileStub as unknown as Record<PropertyKey, unknown>)[promisify.custom] = (
    file: string,
    args: string[],
  ): Promise<{ stdout: string; stderr: string }> => {
    execFileState.calls.push({ file, args });
    const out = execFileState.handler(file, args);
    if (out === null) return Promise.reject(new Error(`${file} exited non-zero`));
    return Promise.resolve({ stdout: out, stderr: '' });
  };
  return { ...actual, execFile: execFileStub };
});

const dockerStats = vi.hoisted(() => ({
  observedAt: null as string | null,
  snapshot: [] as Array<{ id: string; name: string; status: string }>,
}));

vi.mock('../../../../lib/docker-stats.js', () => ({
  getCachedDockerContainerLifecycleObservedAt: () => dockerStats.observedAt,
  getCachedDockerContainerLifecycleSnapshot: () => dockerStats.snapshot,
}));

import {
  _resetWorkspaceStatusReaderForTests,
  parsePorcelainV2Status,
  readDockerContainerNames,
  readMrUrlCached,
  readWorkspaceAheadBehind,
  readWorkspaceGitStatus,
} from '../workspace-status-reader.js';

describe('workspace-status-reader', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    execFileState.calls = [];
    execFileState.handler = () => '';
    dockerStats.observedAt = null;
    dockerStats.snapshot = [];
    _resetWorkspaceStatusReaderForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('parsePorcelainV2Status parses branch and counts changed/untracked entries', () => {
    const out =
      '# branch.oid abc\n# branch.head feature/pan-1\n1 .M N... 100644 100644 100644 a b src/x.ts\n? new.txt\n';
    expect(parsePorcelainV2Status(out)).toEqual({ branch: 'feature/pan-1', uncommittedFiles: 2 });
    expect(parsePorcelainV2Status('# branch.head (detached)\n')).toEqual({ branch: 'HEAD', uncommittedFiles: 0 });
  });

  it('readWorkspaceGitStatus: two concurrent calls spawn exactly 2 git children, shared and TTL-cached', async () => {
    execFileState.handler = (file, args) => {
      if (file !== 'git') return null;
      if (args[0] === 'status') return '# branch.head feature/pan-1\n';
      if (args[0] === 'log') return 'a commit subject\n';
      return null;
    };

    const [a, b] = await Promise.all([readWorkspaceGitStatus('/r'), readWorkspaceGitStatus('/r')]);
    expect(a).toEqual({ branch: 'feature/pan-1', uncommittedFiles: 0, latestCommit: 'a commit subject' });
    expect(b).toBe(a);
    expect(execFileState.calls).toHaveLength(2);
    expect(execFileState.calls.every((c) => c.file === 'git')).toBe(true);
    expect(execFileState.calls.some((c) => c.args.join(' ') === 'status --porcelain=v2 --branch --no-ahead-behind --ignore-submodules=dirty')).toBe(true);
    expect(execFileState.calls.some((c) => c.args.join(' ') === 'log -1 --format=%s')).toBe(true);

    execFileState.calls = [];
    await vi.advanceTimersByTimeAsync(9_999);
    await readWorkspaceGitStatus('/r');
    expect(execFileState.calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await readWorkspaceGitStatus('/r');
    expect(execFileState.calls).toHaveLength(2);
  });

  it('readWorkspaceGitStatus: a failing status answers null; a failing log with good status answers empty latestCommit', async () => {
    execFileState.handler = () => null;
    expect(await readWorkspaceGitStatus('/r1')).toBeNull();

    execFileState.handler = (file, args) => {
      if (file !== 'git') return null;
      if (args[0] === 'status') return '# branch.head main\n';
      return null; // log fails
    };
    expect(await readWorkspaceGitStatus('/r2')).toEqual({ branch: 'main', uncommittedFiles: 0, latestCommit: '' });
  });

  it('readWorkspaceAheadBehind: rev-list success, rev-list failure + git remote, both failing', async () => {
    execFileState.handler = (file, args) => {
      if (file !== 'git' || args[0] !== 'rev-list') return null;
      return '3\t1\n';
    };
    expect(await readWorkspaceAheadBehind('/r1')).toEqual({ ahead: 3, behind: 1, hasOrigin: true });
    expect(execFileState.calls).toHaveLength(1);

    execFileState.handler = (file, args) => {
      if (file !== 'git') return null;
      if (args[0] === 'rev-list') return null;
      if (args[0] === 'remote') return 'upstream\n';
      return null;
    };
    expect(await readWorkspaceAheadBehind('/r2')).toEqual({ ahead: 0, behind: 0, hasOrigin: false });

    execFileState.handler = () => null;
    expect(await readWorkspaceAheadBehind('/r3')).toBeNull();
  });

  it('readDockerContainerNames: fresh snapshot, stale snapshot shared single read, rejection not cached, fresh option bypasses', async () => {
    dockerStats.observedAt = new Date(0).toISOString();
    dockerStats.snapshot = [{ id: '1', name: 'c1', status: 'Up 1 minute' }];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await readDockerContainerNames()).toEqual([{ name: 'c1', status: 'Up 1 minute' }]);
    expect(execFileState.calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(11_000); // total 16s since observedAt
    execFileState.handler = (file) => (file === 'docker' ? 'd1\tUp 2 minutes\n' : null);
    const [a, b] = await Promise.all([readDockerContainerNames(), readDockerContainerNames()]);
    expect(a).toEqual([{ name: 'd1', status: 'Up 2 minutes' }]);
    expect(b).toEqual(a);
    expect(execFileState.calls).toHaveLength(1);
    expect(execFileState.calls[0]).toEqual({ file: 'docker', args: ['ps', '-a', '--format', '{{.Names}}\t{{.Status}}'] });

    _resetWorkspaceStatusReaderForTests();
    execFileState.calls = [];
    execFileState.handler = () => null;
    await expect(readDockerContainerNames()).rejects.toThrow();
    execFileState.handler = (file) => (file === 'docker' ? 'e1\tUp 3 minutes\n' : null);
    expect(await readDockerContainerNames()).toEqual([{ name: 'e1', status: 'Up 3 minutes' }]);

    dockerStats.observedAt = new Date(Date.now() - 2_000).toISOString();
    dockerStats.snapshot = [{ id: '2', name: 'fresh-stale', status: 'Up' }];
    execFileState.calls = [];
    execFileState.handler = (file) => (file === 'docker' ? 'f1\tUp 4 minutes\n' : null);
    expect(await readDockerContainerNames({ fresh: true })).toEqual([{ name: 'f1', status: 'Up 4 minutes' }]);
    expect(execFileState.calls).toHaveLength(1);
  });

  it('readMrUrlCached: one loader call for two concurrent callers, reused at 29999ms, reloaded at 30000ms', async () => {
    const load = vi.fn(async () => null as string | null);
    const [a, b] = await Promise.all([readMrUrlCached('pan-1', load), readMrUrlCached('pan-1', load)]);
    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29_999);
    await readMrUrlCached('PAN-1', load);
    expect(load).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await readMrUrlCached('pan-1', load);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
