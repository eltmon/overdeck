/**
 * PAN-7119 D-6: from a dashboard copy, `pan restart` moves a supervisor of
 * another build onto the copy after the approval gate and the restart lock,
 * and before the old dashboard stops. An old supervisor would otherwise treat
 * the new dashboard as foreign and stop it. Uses the PAN-7054 harness: every
 * lifecycle step is mocked and the event log is real.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  moveSupervisorToCopy: vi.fn(),
  waitForRestartApproval: vi.fn(),
  acquireRestartLock: vi.fn(),
  ensureHerdr: vi.fn(),
  stopDashboard: vi.fn(),
  restartCliproxy: vi.fn(),
  waitForDashboardHealth: vi.fn(),
  exitCli: vi.fn(),
  spawn: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock('../../exit.js', () => ({ exitCli: mocks.exitCli }));
vi.mock('child_process', async (importActual) => ({
  ...(await importActual<typeof import('child_process')>()),
  execFileSync: mocks.execFileSync,
  spawn: mocks.spawn,
}));
vi.mock('../../../lib/restart-gate-client.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/restart-gate-client.js')>()),
  waitForRestartApproval: mocks.waitForRestartApproval,
}));
vi.mock('../../../lib/restart-lock.js', () => ({
  acquireRestartLock: mocks.acquireRestartLock,
  readRestartLockHolder: async () => null,
}));
vi.mock('../../../lib/herdr-setup/ensure.js', () => ({
  ensureHerdr: mocks.ensureHerdr,
  isHerdrSetupSkipped: (report: object) => 'skipped' in report,
}));
vi.mock('../../../lib/platform-lifecycle.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/platform-lifecycle.js')>()),
  readPlatformConfig: () => ({ dashboardPort: 1, dashboardApiPort: 2, traefikEnabled: false, traefikDomain: 'x', traefikDir: '/x' }),
  openDashboardLogStdio: () => ['ignore', 'ignore', 'ignore'],
  stopDashboard: mocks.stopDashboard,
  restartCliproxy: mocks.restartCliproxy,
  waitForDashboardHealth: mocks.waitForDashboardHealth,
}));
vi.mock('../../../lib/dev-supervisor.js', () => ({ readDevSupervisorMarker: () => null, devSupervisorRefusalLines: () => [] }));
vi.mock('../../../lib/supervisor.js', () => ({ stopSupervisorProcess: () => undefined, startSupervisorProcess: () => undefined }));
vi.mock('../../../lib/cliproxy.js', () => ({ stopCliproxy: null, startCliproxy: null, isCliproxyRunning: null, installCliproxy: null, cliproxyWaitsForModel: () => false }));
vi.mock('../../../lib/config-yaml/load.js', () => ({ loadConfigSync: () => ({ config: { resources: { dashboardCpuWeight: 100 } } }) }));
// The bundle need not be built for this test.
vi.mock('../../../lib/deploy/active-dashboard-bundle.js', () => ({
  readActiveDashboardBundle: () => ({ serverPath: process.execPath, repoRoot: '/repo' }),
}));
vi.mock('../../../lib/deploy/dashboard-bundle-integrity.js', () => ({ dashboardServerBootFailure: () => null }));

vi.mock('../../../lib/deploy/copy-supervisor.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/deploy/copy-supervisor.js')>()),
  moveSupervisorToCopy: mocks.moveSupervisorToCopy,
}));

const { restartCommand } = await import('../restart.js');
const { readRestartEvents } = await import('../../../lib/restart-status.js');

const herdr = (server: { running: boolean; reason?: string }) => ({ session: 'overdeck', server: { managedBy: 'detached', ...server }, warnings: [] });

let home: string;

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  home = mkdtempSync(join(tmpdir(), 'pan-7119-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('OVERDECK_AGENT_ID', undefined);
  vi.stubEnv('OVERDECK_RESTART_INITIATOR', undefined);
  vi.stubEnv('OVERDECK_RESTART_LOCK_HELD', undefined);
  vi.stubEnv('OVERDECK_RESTART_GATE_CLAIMED', undefined);
  vi.spyOn(process, 'cwd').mockReturnValue(home);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.waitForRestartApproval.mockResolvedValue({ proceed: true, reason: 'claimed', detail: '' });
  mocks.acquireRestartLock.mockResolvedValue({ refresh: async () => undefined, release: async () => undefined });
  mocks.ensureHerdr.mockResolvedValue(herdr({ running: true }));
  mocks.stopDashboard.mockResolvedValue(undefined);
  mocks.restartCliproxy.mockResolvedValue(undefined);
  mocks.waitForDashboardHealth.mockResolvedValue(undefined);
  mocks.spawn.mockReturnValue({ pid: 4242, unref: () => undefined });
  mocks.moveSupervisorToCopy.mockResolvedValue({ kind: 'not-a-copy' });
});

afterEach(() => {
  expect(mocks.execFileSync).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe('pan restart from a dashboard copy (PAN-7119)', () => {
  it('moves the supervisor after the gate and the lock, before the old dashboard stops', async () => {
    const order: string[] = [];
    mocks.waitForRestartApproval.mockImplementation(async () => { order.push('approval'); return { proceed: true, reason: 'claimed', detail: '' }; });
    mocks.acquireRestartLock.mockImplementation(async () => {
      order.push('lock');
      return { refresh: async () => undefined, release: async () => undefined };
    });
    mocks.moveSupervisorToCopy.mockImplementation(async () => {
      order.push('move-supervisor');
      return { kind: 'restarted', manager: 'process', buildCommit: null };
    });
    mocks.stopDashboard.mockImplementation(async () => { order.push('stop'); });

    await restartCommand({ full: true });

    expect(order).toEqual(['approval', 'lock', 'move-supervisor', 'stop']);
    expect(process.exitCode).toBeUndefined();
  });

  it('warns with the error and still restarts the dashboard when the move fails', async () => {
    mocks.moveSupervisorToCopy.mockResolvedValue({ kind: 'failed', manager: 'systemd', error: 'unit refused to start' });

    await restartCommand({ full: true });

    const warned = vi.mocked(console.warn).mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned).toContain('The supervisor still runs another version: unit refused to start. Run pan restart again to move it.');
    expect(mocks.stopDashboard).toHaveBeenCalled();
    expect(mocks.waitForDashboardHealth).toHaveBeenCalled();
    expect((await readRestartEvents()).at(-1)).toMatchObject({ success: true, phase: 'healthy' });
  });
});
