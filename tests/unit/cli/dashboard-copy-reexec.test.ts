/**
 * PAN-7119 WI-2: dashboard launch verbs re-run from a dashboard copy, so the
 * dashboard never runs from files a later npx or npm run can replace.
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import { runFromDashboardCopy, type DashboardCopyReexecDeps } from '../../../src/cli/dashboard-copy-reexec.js';

const NPX_ROOT = '/home/u/.npm/_npx/abc/node_modules/@overdeck/core';
const COPY_ROOT = '/home/u/.overdeck/dashboard-copies/2.0.0-abcdef012345/node_modules/@overdeck/core';

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

class FakeChild extends EventEmitter {
  readonly kill = vi.fn((_signal?: NodeJS.Signals) => true);
}

function harness(overrides: Partial<DashboardCopyReexecDeps> = {}) {
  const child = new FakeChild();
  const signals = new Map<string, () => void>();
  const stderr: string[] = [];
  const deps: Partial<DashboardCopyReexecDeps> = {
    packageRoot: NPX_ROOT,
    home: '/home/u/.overdeck',
    execPath: '/usr/bin/node',
    env: { FOO: 'bar' },
    installKindOf: () => 'npx',
    hasCopy: () => false,
    ensureDashboardCopy: vi.fn(async () => ({ root: COPY_ROOT, created: true })),
    readVersion: async () => '2.0.0',
    hostApiPort: () => 3011,
    fetchHealth: vi.fn(async () => { throw new Error('connection refused'); }),
    spawn: vi.fn(() => child as unknown as ChildProcess),
    onSignal: (signal, handler) => void signals.set(signal, handler),
    stderr: (line) => void stderr.push(line),
    exit: vi.fn((code: number): never => { throw new ExitCalled(code); }),
    ...overrides,
  };
  return { deps, child, signals, stderr };
}

/**
 * Run the command; when it spawns the child, let `finish` end the fake child
 * once runFromDashboardCopy has attached its listeners (they attach in the
 * same synchronous step as the spawn).
 */
async function runWithChild(
  verb: 'serve' | 'up' | 'restart' | 'connect' | 'join',
  argv: string[],
  h: ReturnType<typeof harness>,
  finish: (child: FakeChild) => void,
): Promise<number> {
  const spawn = h.deps.spawn as ReturnType<typeof vi.fn>;
  spawn.mockImplementation(() => {
    queueMicrotask(() => finish(h.child));
    return h.child as unknown as ChildProcess;
  });
  const error = await runFromDashboardCopy(verb, argv, h.deps).then(() => null, (err: unknown) => err);
  if (!(error instanceof ExitCalled)) throw new Error(`expected an exit, got ${String(error)}`);
  return error.code;
}

describe('runFromDashboardCopy', () => {
  it('re-runs the command from the copy with the same arguments and exits with its code', async () => {
    const h = harness();

    const code = await runWithChild('restart', ['node', 'pan', 'restart', '--now'], h, (child) => child.emit('exit', 3, null));

    expect(code).toBe(3);
    expect(h.deps.spawn).toHaveBeenCalledWith(
      '/usr/bin/node',
      [`${COPY_ROOT}/dist/cli/index.js`, 'restart', '--now'],
      { stdio: 'inherit', env: { FOO: 'bar' } },
    );
    expect(h.deps.ensureDashboardCopy).toHaveBeenCalledWith(expect.objectContaining({ root: NPX_ROOT, kind: 'npx' }));
  });

  it('forwards SIGTERM to the child and exits with 128 plus the signal number', async () => {
    const h = harness();

    const code = await runWithChild('up', ['node', 'pan', 'up'], h, (child) => {
      h.signals.get('SIGTERM')?.();
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      child.emit('exit', null, 'SIGTERM');
    });

    expect(code).toBe(143);
    expect(h.signals.has('SIGINT')).toBe(true);
    expect(h.signals.has('SIGHUP')).toBe(true);
  });

  it('prints the one-time line only when a copy is built', async () => {
    const h = harness({
      ensureDashboardCopy: vi.fn(async (input) => {
        input.onBuild?.();
        return { root: COPY_ROOT, created: true };
      }),
    });

    await runWithChild('serve', ['node', 'pan', 'serve'], h, (child) => child.emit('exit', 0, null));

    expect(h.stderr).toEqual(['Preparing Overdeck 2.0.0 for the dashboard (one time)…']);
  });

  it('warns once and runs in place when the copy cannot be made', async () => {
    const h = harness({ ensureDashboardCopy: vi.fn(async () => { throw new Error('disk full'); }) });

    await runFromDashboardCopy('restart', ['node', 'pan', 'restart'], h.deps);

    expect(h.deps.spawn).not.toHaveBeenCalled();
    expect(h.deps.exit).not.toHaveBeenCalled();
    expect(h.stderr).toEqual([
      `Overdeck could not make its own copy of the dashboard (disk full), so it runs from ${NPX_ROOT}. `
      + 'A later npx or npm run can break it until you restart it.',
    ]);
  });

  it('makes no copy for connect under npx', async () => {
    const h = harness();

    await runFromDashboardCopy('connect', ['node', 'pan', 'connect'], h.deps);

    expect(h.deps.ensureDashboardCopy).not.toHaveBeenCalled();
    expect(h.deps.spawn).not.toHaveBeenCalled();
  });

  it('copies connect from the connect runtime', async () => {
    const h = harness({ installKindOf: () => 'runtime' });

    await runWithChild('connect', ['node', 'pan', 'connect'], h, (child) => child.emit('exit', 0, null));

    expect(h.deps.ensureDashboardCopy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'runtime' }));
  });

  it('runs in place when the root is not npm-managed', async () => {
    const h = harness({ installKindOf: () => null });

    await runFromDashboardCopy('up', ['node', 'pan', 'up'], h.deps);

    expect(h.deps.fetchHealth).not.toHaveBeenCalled();
    expect(h.deps.ensureDashboardCopy).not.toHaveBeenCalled();
    expect(h.deps.spawn).not.toHaveBeenCalled();
  });

  describe('a running dashboard of another version (D-11)', () => {
    it.each([
      ['1.0.0', 'Overdeck 1.0.0'],
      [undefined, 'Overdeck an older version'],
    ])('leaves version %s alone, prints one line and exits 0', async (version, named) => {
      const h = harness({ fetchHealth: vi.fn(async () => ({ mode: 'primary', pid: 42, version })) });

      await expect(runFromDashboardCopy('serve', ['node', 'pan', 'serve', '--port', '4011'], h.deps))
        .rejects.toEqual(new ExitCalled(0));

      expect(h.deps.fetchHealth).toHaveBeenCalledWith('http://127.0.0.1:4011/api/health', 2_000);
      expect(h.stderr).toEqual([
        `${named} is already running at http://localhost:4011, so nothing was changed. `
        + 'To move it to 2.0.0: npx --yes @overdeck/core@2.0.0 restart',
      ]);
      expect(h.deps.ensureDashboardCopy).not.toHaveBeenCalled();
      expect(h.deps.spawn).not.toHaveBeenCalled();
    });

    it('goes on when the same version answers', async () => {
      const h = harness({ fetchHealth: vi.fn(async () => ({ mode: 'primary', pid: 42, version: '2.0.0' })) });

      await runWithChild('up', ['node', 'pan', 'up'], h, (child) => child.emit('exit', 0, null));

      expect(h.deps.fetchHealth).toHaveBeenCalledWith('http://127.0.0.1:3011/api/health', 2_000);
      expect(h.stderr).toEqual([]);
    });

    it('goes on for a body that is not a primary Overdeck dashboard', async () => {
      const h = harness({ fetchHealth: vi.fn(async () => ({ hello: 'world' })) });

      await runWithChild('serve', ['node', 'pan', 'serve'], h, (child) => child.emit('exit', 0, null));

      expect(h.deps.fetchHealth).toHaveBeenCalledWith('http://127.0.0.1:3011/api/health', 2_000);
    });

    it('checks the version when it already runs from a copy', async () => {
      const h = harness({
        installKindOf: () => null,
        hasCopy: () => true,
        fetchHealth: vi.fn(async () => ({ mode: 'primary', pid: 42, version: '1.0.0' })),
      });

      await expect(runFromDashboardCopy('up', ['node', 'pan', 'up'], h.deps)).rejects.toEqual(new ExitCalled(0));
    });

    it('does not check for restart', async () => {
      const h = harness({ fetchHealth: vi.fn(async () => ({ mode: 'primary', pid: 42, version: '1.0.0' })) });

      await runWithChild('restart', ['node', 'pan', 'restart'], h, (child) => child.emit('exit', 0, null));

      expect(h.deps.fetchHealth).not.toHaveBeenCalled();
    });
  });
});
