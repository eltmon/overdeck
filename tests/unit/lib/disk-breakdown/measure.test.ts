import { describe, expect, it, vi } from 'vitest';

import { createDiskMeasurer, type ExecFileFn, type MeasureDeps } from '../../../../src/lib/disk-breakdown/measure.js';

/**
 * PAN-5846 WI-4: the disk measurer's command parsing — df, du with the D7
 * `--time` fallback, git worktree discovery (D8), and Docker. Every call is
 * a fake; no real command runs and no real path is read.
 */

const NOW = new Date('2026-12-03T12:00:00.000Z');

type Call = { file: string; args: readonly string[]; cwd?: string };

function execError(message: string, fields: { stdout?: string; stderr?: string } = {}): Error {
  return Object.assign(new Error(message), { stdout: fields.stdout ?? '', stderr: fields.stderr ?? '' });
}

function makeDeps(exec: ExecFileFn, overrides: Partial<MeasureDeps> = {}): MeasureDeps {
  return {
    execFile: exec,
    stat: vi.fn(async () => ({ dev: 1, mtimeMs: Date.parse('2026-11-30T00:00:00.000Z'), isDirectory: () => true })),
    realpath: async (path) => path,
    readdir: async () => [],
    sumUnshared: async () => 0,
    now: () => NOW,
    ...overrides,
  };
}

describe('readFilesystem', () => {
  it('parses a df -P line whose mount point holds a space', async () => {
    const calls: Call[] = [];
    const measurer = createDiskMeasurer(makeDeps(async (file, args) => {
      calls.push({ file, args });
      return {
        stdout: 'Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/nvme1n1p5 871880900 742703948  84814152      90% /mnt/My Disk\n',
        stderr: '',
      };
    }));
    const fs = await measurer.readFilesystem('/home/u/.overdeck');
    expect(calls).toEqual([{ file: 'df', args: ['-P', '-k', '/home/u/.overdeck'] }]);
    expect(fs).toEqual({
      path: '/home/u/.overdeck',
      mount: '/mnt/My Disk',
      totalBytes: 871880900 * 1024,
      usedBytes: 742703948 * 1024,
      freeBytes: 84814152 * 1024,
      usedPercent: Math.round((742703948 / (742703948 + 84814152)) * 100),
      measuredAt: NOW.toISOString(),
    });
  });

  it('throws when df prints no filesystem line', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => ({ stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n', stderr: '' })));
    await expect(measurer.readFilesystem('/x')).rejects.toThrow('no filesystem line');
  });
});

describe('measureDir', () => {
  it('reads KiB × 1024 and the newest-change epoch from du --time', async () => {
    const calls: Call[] = [];
    const measurer = createDiskMeasurer(makeDeps(async (file, args) => {
      calls.push({ file, args });
      return { stdout: '2048\t1764700000\t/w\n', stderr: '' };
    }));
    expect(await measurer.measureDir('/w')).toEqual({ bytes: 2_097_152, newestChange: new Date(1764700000 * 1000).toISOString() });
    expect(calls[0]).toEqual({ file: 'du', args: ['-s', '-k', '-x', '--time', '--time-style=+%s', '/w'] });
  });

  it('falls back once when du rejects --time, then never passes it again (D7)', async () => {
    const calls: Call[] = [];
    const deps = makeDeps(async (file, args) => {
      calls.push({ file, args });
      if (args.includes('--time')) throw execError('Command failed: du', { stderr: "du: unrecognized option '--time'\nTry 'du --help'" });
      return { stdout: `4\t${args.at(-1)}\n`, stderr: '' };
    });
    const measurer = createDiskMeasurer(deps);

    expect(await measurer.measureDir('/a')).toEqual({ bytes: 4096, newestChange: '2026-11-30T00:00:00.000Z' });
    expect(await measurer.measureDir('/b')).toEqual({ bytes: 4096, newestChange: '2026-11-30T00:00:00.000Z' });
    expect(calls.map((call) => call.args)).toEqual([
      ['-s', '-k', '-x', '--time', '--time-style=+%s', '/a'],
      ['-s', '-k', '-x', '/a'],
      ['-s', '-k', '-x', '/b'],
    ]);
    expect(measurer.duSupportsTime()).toBe(false);
    expect(deps.stat).toHaveBeenCalledWith('/a');
  });

  it('keeps the total when du exits non-zero over an unreadable subdirectory', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => {
      throw execError('Command failed: du', { stdout: '10\t1764700000\t/w\n', stderr: "du: cannot read directory '/w/root-owned': Permission denied" });
    }));
    expect((await measurer.measureDir('/w')).bytes).toBe(10_240);
  });

  it('rethrows a du failure that printed no total', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => {
      throw execError('Command failed: du', { stderr: "du: cannot access '/gone': No such file or directory" });
    }));
    await expect(measurer.measureDir('/gone')).rejects.toThrow('Command failed: du');
  });
});

describe('measureWorktree', () => {
  it('splits node_modules and .venv out of the worktree total', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => ({
      stdout: [
        '1000\t1764700001\t/p/workspaces/feature-pan-1/node_modules',
        '2000\t1764700002\t/p/workspaces/feature-pan-1/.venv',
        '10\t1764700003\t/p/workspaces/feature-pan-1/src',
        '3010\t1764700003\t/p/workspaces/feature-pan-1',
      ].join('\n'),
      stderr: '',
    })));
    expect(await measurer.measureWorktree('/p/workspaces/feature-pan-1')).toEqual({
      bytes: 3010 * 1024,
      newestChange: new Date(1764700003 * 1000).toISOString(),
      nodeModulesBytes: 1000 * 1024,
      venvBytes: 2000 * 1024,
      venvNewestChange: new Date(1764700002 * 1000).toISOString(),
    });
  });

  it('reports null children when the worktree has none', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => ({ stdout: '5\t1764700000\t/w\n', stderr: '' })));
    expect(await measurer.measureWorktree('/w')).toMatchObject({ nodeModulesBytes: null, venvBytes: null, venvNewestChange: null });
  });
});

describe('listWorktrees (D8)', () => {
  const PROJECT = '/home/u/Projects/overdeck';
  const OVERDECK_HOME = '/home/u/.overdeck';
  const PORCELAIN = [
    `worktree ${PROJECT}`, 'HEAD aaa', 'branch refs/heads/main', '',
    'worktree /home/u/Projects/hoff-pan-34', 'HEAD bbb', 'detached', '',
    `worktree ${OVERDECK_HOME}/deployments/dashboard/.pan-reload-generation-a`, 'HEAD ccc', 'detached', '',
    `worktree ${PROJECT}/workspaces/feature-pan-12/.swarm/worker-1`, 'HEAD ddd', 'branch refs/heads/feature/pan-12-worker-1', '',
    'worktree /home/u/Projects/gone', 'HEAD eee', 'branch refs/heads/feature/pan-99', '',
  ].join('\n');

  function deps(calls: Call[]): MeasureDeps {
    return makeDeps(async (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd });
      return { stdout: PORCELAIN, stderr: '' };
    }, {
      readdir: async (path) => (path === `${PROJECT}/workspaces` ? ['feature-pan-12', 'README.md', 'scratch'] : []),
      stat: async (path) => {
        if (path === '/home/u/Projects/gone') throw new Error('ENOENT');
        return { dev: 1, mtimeMs: 0, isDirectory: () => path !== `${PROJECT}/workspaces/README.md` };
      },
    });
  }

  it('lists workspace dirs and out-of-tree worktrees, dropping the primary, deployments, nested and missing paths', async () => {
    const calls: Call[] = [];
    const worktrees = await createDiskMeasurer(deps(calls)).listWorktrees({ path: PROJECT }, OVERDECK_HOME);
    expect(worktrees).toEqual([
      { path: `${PROJECT}/workspaces/feature-pan-12`, branch: null, issueId: 'PAN-12' },
      { path: '/home/u/Projects/hoff-pan-34', branch: null, issueId: 'PAN-34' },
    ]);
    expect(calls).toEqual([{ file: 'git', args: ['worktree', 'list', '--porcelain'], cwd: PROJECT }]);
  });

  it('takes the issue id from the branch before the directory name', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => ({
      stdout: `worktree ${PROJECT}\nbranch refs/heads/main\n\nworktree /home/u/Projects/hoff-pan-1\nbranch refs/heads/feature/pan-5687\n\nworktree /home/u/Projects/scratch\nbranch refs/heads/fix/thing\n\nworktree /home/u/.t3/worktrees/overdeck/t3-62a832cd-6a5cbe22\nbranch refs/heads/t3/compare-worktree-handling\n\nworktree /home/u/Projects/hoff-f11\nbranch refs/heads/fix/pan-5701-activate-origin\n`,
      stderr: '',
    })));
    expect(await measurer.listWorktrees({ path: PROJECT, workspacesDir: 'ws' }, OVERDECK_HOME)).toEqual([
      { path: '/home/u/Projects/hoff-pan-1', branch: 'feature/pan-5687', issueId: 'PAN-5687' },
      { path: '/home/u/Projects/scratch', branch: 'fix/thing', issueId: null },
      // A hash-like directory name is not an issue id.
      { path: '/home/u/.t3/worktrees/overdeck/t3-62a832cd-6a5cbe22', branch: 't3/compare-worktree-handling', issueId: null },
      { path: '/home/u/Projects/hoff-f11', branch: 'fix/pan-5701-activate-origin', issueId: 'PAN-5701' },
    ]);
  });

  it('still lists workspace dirs when the project is not a git repository (polyrepo wrapper)', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => { throw execError('not a git repository'); }, {
      readdir: async () => ['feature-min-7-slot-2'],
    }));
    expect(await measurer.listWorktrees({ path: '/p' }, OVERDECK_HOME)).toEqual([
      { path: '/p/workspaces/feature-min-7-slot-2', branch: null, issueId: 'MIN-7' },
    ]);
  });
});

describe('readDocker', () => {
  it('reads the server major, the root dir and the df sources', async () => {
    const calls: Call[] = [];
    const measurer = createDiskMeasurer(makeDeps(async (file, args) => {
      calls.push({ file, args });
      if (args[0] === 'version') return { stdout: '29.3.0\n', stderr: '' };
      if (args[0] === 'info') return { stdout: '/var/lib/docker\n', stderr: '' };
      return { stdout: '{"Images":[{"Containers":"0","UniqueSize":"1GB"}],"Containers":[],"Volumes":[],"BuildCache":[]}', stderr: '' };
    }));
    const read = await measurer.readDocker();
    expect(read.serverMajor).toBe(29);
    expect(read.rootDir).toBe('/var/lib/docker');
    expect(read.sources.find((source) => source.id === 'docker:images-unused')).toMatchObject({ bytes: 1e9, count: 1 });
    expect(calls.map((call) => call.args)).toEqual([
      ['version', '--format', '{{.Server.Version}}'],
      ['info', '--format', '{{.DockerRootDir}}'],
      ['system', 'df', '-v', '--format', '{{json .}}'],
    ]);
  });
});

describe('probeTool, sameDevice, realPath, measureUnshared', () => {
  it('probes a tool by its --version exit', async () => {
    const measurer = createDiskMeasurer(makeDeps(async (file) => {
      if (file === 'uv') throw execError('spawn uv ENOENT');
      return { stdout: '1.0.0', stderr: '' };
    }));
    expect(await measurer.probeTool('bun')).toBe(true);
    expect(await measurer.probeTool('uv')).toBe(false);
  });

  it('compares devices and treats a stat failure as a different device', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => ({ stdout: '', stderr: '' }), {
      stat: async (path) => {
        if (path === '/missing') throw new Error('ENOENT');
        return { dev: path.startsWith('/mnt') ? 2 : 1, mtimeMs: 0, isDirectory: () => true };
      },
    }));
    expect(await measurer.sameDevice('/a', '/b')).toBe(true);
    expect(await measurer.sameDevice('/a', '/mnt/x')).toBe(false);
    expect(await measurer.sameDevice('/a', '/missing')).toBe(false);
  });

  it('resolves a real path, or keeps the path when it cannot', async () => {
    const measurer = createDiskMeasurer(makeDeps(async () => ({ stdout: '', stderr: '' }), {
      realpath: async (path) => {
        if (path === '/missing') throw new Error('ENOENT');
        return `/real${path}`;
      },
    }));
    expect(await measurer.realPath('/a')).toBe('/real/a');
    expect(await measurer.realPath('/missing')).toBe('/missing');
  });

  it('measures unshared bytes through the injected walker', async () => {
    const sumUnshared = vi.fn(async () => 42);
    const measurer = createDiskMeasurer(makeDeps(async () => ({ stdout: '', stderr: '' }), { sumUnshared }));
    expect(await measurer.measureUnshared('/c')).toBe(42);
    expect(sumUnshared).toHaveBeenCalledWith('/c');
  });
});
