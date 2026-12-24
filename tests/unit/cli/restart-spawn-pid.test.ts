import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const processMocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('child_process', async (importActual) => ({
  ...(await importActual<typeof import('child_process')>()),
  execFileSync: processMocks.execFileSync,
  spawn: processMocks.spawn,
}));

import { spawnDashboardDetached } from '../../../src/cli/commands/restart.js';

const fixtureRoots: string[] = [];
const config = {
  dashboardPort: 3010,
  dashboardApiPort: 3011,
  traefikEnabled: false,
  traefikDomain: 'overdeck.localhost',
} as Parameters<typeof spawnDashboardDetached>[0];

function createDashboardBundleFixture(): { serverPath: string; repoRoot: string } {
  const repoRoot = mkdtempSync(join(tmpdir(), 'overdeck-dashboard-spawn-pid-'));
  fixtureRoots.push(repoRoot);
  const serverPath = join(repoRoot, 'dist', 'dashboard', 'server.js');
  mkdirSync(join(repoRoot, 'dist', 'dashboard'), { recursive: true });
  writeFileSync(serverPath, 'export {};');
  return { serverPath, repoRoot };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of fixtureRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('dashboard spawn pid handles', () => {
  it('starts no second dashboard when systemd-run times out, because the unit may exist (PAN-7054)', () => {
    processMocks.execFileSync.mockImplementation(() => { throw Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }); });
    expect(() => spawnDashboardDetached(config, createDashboardBundleFixture())).toThrow('systemd-run did not answer within 30s');
    expect(processMocks.spawn).not.toHaveBeenCalled();
  });

  it('returns the detached child pid when systemd-run is unavailable', async () => {
    const bundle = createDashboardBundleFixture();
    const child = { pid: 4321, unref: vi.fn() };
    processMocks.execFileSync.mockImplementation(() => { throw new Error('systemd unavailable'); });
    processMocks.spawn.mockReturnValue(child);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const handle = spawnDashboardDetached(config, bundle);

    expect(handle.pid).toBeTypeOf('function');
    await expect(handle.pid!()).resolves.toBe(4321);
  });

  it('returns an immediately available systemd MainPID', async () => {
    const bundle = createDashboardBundleFixture();
    processMocks.execFileSync.mockReturnValue(undefined);
    const runSystemctl = vi.fn(() => '5432\n');

    const handle = spawnDashboardDetached(config, { ...bundle, runSystemctl });

    await expect(handle.pid!()).resolves.toBe(5432);
    expect(runSystemctl).toHaveBeenCalledWith([
      '--user', 'show', '-p', 'MainPID', '--value', 'overdeck-dashboard-0.service',
    ]);
  });

  it('polls MainPID=0 until systemd reports the server pid', async () => {
    const bundle = createDashboardBundleFixture();
    processMocks.execFileSync.mockReturnValue(undefined);
    const runSystemctl = vi.fn()
      .mockReturnValueOnce('0\n')
      .mockReturnValueOnce('6543\n');
    const handle = spawnDashboardDetached(config, { ...bundle, runSystemctl });

    const pidPromise = handle.pid!();
    await vi.advanceTimersByTimeAsync(100);

    await expect(pidPromise).resolves.toBe(6543);
    expect(runSystemctl).toHaveBeenCalledTimes(2);
  });

  it('starts the systemd unit with the default dashboard CPUWeight (PAN-4311)', () => {
    const bundle = createDashboardBundleFixture();
    processMocks.execFileSync.mockReturnValue(undefined);

    spawnDashboardDetached(config, { ...bundle, runSystemctl: vi.fn(() => '1\n') });

    const [command, args] = processMocks.execFileSync.mock.calls.at(-1)!;
    expect(command).toBe('systemd-run');
    expect(args).toContain('--property=CPUWeight=1000');
  });

  it('gives the server its malloc setting, and keeps one the operator set (PAN-7253)', () => {
    const bundle = createDashboardBundleFixture();
    processMocks.execFileSync.mockReturnValue(undefined);
    const launchArgs = (): string[] => {
      spawnDashboardDetached(config, { ...bundle, runSystemctl: vi.fn(() => '1\n') });
      return processMocks.execFileSync.mock.calls.at(-1)![1];
    };

    vi.stubEnv('MALLOC_MMAP_THRESHOLD_', undefined);
    expect(launchArgs()).toContain('MALLOC_MMAP_THRESHOLD_=131072');
    vi.stubEnv('MALLOC_MMAP_THRESHOLD_', '4194304');
    expect(launchArgs()).toContain('MALLOC_MMAP_THRESHOLD_=4194304');
    vi.unstubAllEnvs();
  });

  it('starts the systemd unit with a configured dashboard CPUWeight (PAN-4311)', () => {
    const bundle = createDashboardBundleFixture();
    processMocks.execFileSync.mockReturnValue(undefined);

    spawnDashboardDetached(config, { ...bundle, dashboardCpuWeight: 400, runSystemctl: vi.fn(() => '1\n') });

    const [, args] = processMocks.execFileSync.mock.calls.at(-1)!;
    expect(args).toContain('--property=CPUWeight=400');
    expect(args).not.toContain('--property=CPUWeight=1000');
  });

  it('returns null when the systemd unit has already vanished', async () => {
    const bundle = createDashboardBundleFixture();
    processMocks.execFileSync.mockReturnValue(undefined);
    const runSystemctl = vi.fn(() => { throw new Error('unit not found'); });
    const handle = spawnDashboardDetached(config, { ...bundle, runSystemctl });

    await expect(handle.pid!()).resolves.toBeNull();
  });

  it('does not attempt systemd-run or warn on darwin (PAN-4896)', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    processMocks.execFileSync.mockClear();
    const bundle = createDashboardBundleFixture();
    processMocks.spawn.mockReturnValue({ pid: 4321, unref: vi.fn() });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const handle = spawnDashboardDetached(config, bundle);

    expect(processMocks.execFileSync.mock.calls.some((call) => call[0] === 'systemd-run')).toBe(false);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('PAN-2804'))).toBe(false);
    await expect(handle.pid!()).resolves.toBe(4321);
  });

  it('warns once on linux when systemd-run fails (PAN-2804)', async () => {
    const bundle = createDashboardBundleFixture();
    processMocks.execFileSync.mockImplementation(() => { throw new Error('systemd unavailable'); });
    processMocks.spawn.mockReturnValue({ pid: 4321, unref: vi.fn() });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    spawnDashboardDetached(config, bundle);

    const pan2804Warnings = warn.mock.calls.filter((call) =>
      String(call[0]).includes('could not start the dashboard via systemd-run'));
    expect(pan2804Warnings).toHaveLength(1);
  });
});
