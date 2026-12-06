import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  buildSupervisorRestartArgs,
  createSupervisorRestartSpawner,
  resolveBundledPanInvocation,
} from '../restart-spawn.js';

class FakeChild extends EventEmitter {
  pid = 4242;
  stdout = new PassThrough();
  stderr = new PassThrough();
  unref = vi.fn();
}

describe('supervisor restart spawner', () => {
  it('resolves the bundled pan CLI without relying on daemon PATH', () => {
    const invocation = resolveBundledPanInvocation('file:///opt/overdeck/dist/supervisor/restart-spawn.js');

    expect(invocation).toEqual({
      panBinary: process.execPath,
      panArgsPrefix: ['/opt/overdeck/dist/cli/index.js'],
    });
  });

  it('spawns pan through the stable current link when it runs from a reload generation (PAN-5729)', () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-5729-spawn-'));
    const previous = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = home;
    try {
      const base = join(home, 'deployments', 'dashboard');
      for (const letter of ['a', 'b']) {
        mkdirSync(join(base, `.pan-reload-generation-${letter}`, 'dist', 'cli'), { recursive: true });
        writeFileSync(join(base, `.pan-reload-generation-${letter}`, 'dist', 'cli', 'index.js'), '');
      }
      symlinkSync(join(base, '.pan-reload-generation-b'), join(base, 'current'), 'dir');
      // This supervisor loaded generation a, which is no longer the active one.
      const moduleUrl = pathToFileURL(join(base, '.pan-reload-generation-a', 'dist', 'supervisor', 'restart-spawn.js')).href;

      expect(resolveBundledPanInvocation(moduleUrl).panArgsPrefix).toEqual([join(base, 'current', 'dist', 'cli', 'index.js')]);
    } finally {
      if (previous === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('watchdog restarts pass --resume so autonomous recovery never gates the fleet', () => {
    expect(buildSupervisorRestartArgs()).toContain('--resume');
  });

  it('spawns pan restart --dashboard with a 120s health timeout', async () => {
    const child = new FakeChild();
    const spawnFn = vi.fn(() => child as never);
    const spawnRestart = createSupervisorRestartSpawner({
      panBinary: 'pan',
      cwd: '/primary/overdeck',
      log: vi.fn(),
      spawnFn: spawnFn as never,
    });

    const result = await spawnRestart({ restartLockHeld: true });

    expect(result).toMatchObject({ pid: 4242, error: null });
    expect(spawnFn).toHaveBeenCalledWith('pan', buildSupervisorRestartArgs(), expect.objectContaining({
      cwd: '/primary/overdeck',
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: expect.objectContaining({
        OVERDECK_RESTART_LOCK_HELD: '1',
        OVERDECK_RESTART_INITIATOR: 'supervisor-watchdog',
        OVERDECK_SKIP_SUPERVISOR_CYCLE: '1',
      }),
    }));
    expect(buildSupervisorRestartArgs()).toEqual([
      'restart',
      '--dashboard',
      '--resume',
      '--health-timeout',
      '120000',
    ]);
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it('logs captured child stderr when restart exits nonzero', async () => {
    const child = new FakeChild();
    const log = vi.fn();
    const spawnRestart = createSupervisorRestartSpawner({
      panBinary: 'pan',
      log,
      spawnFn: vi.fn(() => child as never) as never,
    });

    const result = await spawnRestart({ restartLockHeld: true });
    child.stderr.write('health check did not pass within 15000ms\n');
    child.emit('close', 1, null);

    await expect(result.done).rejects.toThrow('pan restart --dashboard exited 1');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('health check did not pass within 15000ms'));
  });

  it('reports a held restart lock without spawning another restart', async () => {
    const spawnFn = vi.fn();
    const spawnRestart = createSupervisorRestartSpawner({
      panBinary: 'pan',
      log: vi.fn(),
      spawnFn: spawnFn as never,
      acquireRestartLockFn: (async () => null) as never,
      readRestartLockHolderFn: (async () => ({ pid: 123, ts: Date.now(), caller: 'pan reload' })) as never,
    });

    await expect(spawnRestart()).resolves.toEqual({
      pid: null,
      error: 'restart in progress (held by PID 123 (pan reload))',
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
