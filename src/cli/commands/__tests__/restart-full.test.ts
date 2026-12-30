/**
 * PAN-7054: `pan restart --full` brings a dead Herdr back, prints its stages,
 * ends within its limits and always leaves a restart event. The event log is
 * real (a temp OVERDECK_HOME); the gate, the lock, Herdr and every lifecycle
 * step are mocked. Vitest gives `child_process` and `node:child_process` one id,
 * so mock it only once: a second, pass-through mock can win and run the real
 * `systemd-run`. The platform is not linux here, so the restart never tries
 * systemd at all, and `afterEach` checks that.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({
  waitForRestartApproval: vi.fn(),
  acquireRestartLock: vi.fn(),
  ensureHerdr: vi.fn(),
  stopDashboard: vi.fn(),
  restartCliproxy: vi.fn(),
  cliproxyWaitsForModel: vi.fn(() => false),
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
vi.mock('../../../lib/cliproxy.js', () => ({ stopCliproxy: null, startCliproxy: null, isCliproxyRunning: null, installCliproxy: null, cliproxyWaitsForModel: mocks.cliproxyWaitsForModel }));
vi.mock('../../../lib/config-yaml/load.js', () => ({ loadConfigSync: () => ({ config: { resources: { dashboardCpuWeight: 100 } } }) }));
// The bundle need not be built for this test.
vi.mock('../../../lib/deploy/active-dashboard-bundle.js', () => ({
  readActiveDashboardBundle: () => ({ serverPath: process.execPath, repoRoot: '/repo' }),
}));
vi.mock('../../../lib/deploy/dashboard-bundle-integrity.js', () => ({ dashboardServerBootFailure: () => null }));

const { restartCommand } = await import('../restart.js');
const { FULL_RESTART_APPROVAL_LIMIT_MS, FULL_RESTART_STAGE_LIMIT_MS, recordFullRestartInterrupts } = await import('../restart-full.js');
const { readRestartEvents } = await import('../../../lib/restart-status.js');

const herdr = (server: { running: boolean; reason?: string }) => ({ session: 'overdeck', server: { managedBy: 'detached', ...server }, warnings: [] });
const printed = () => [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].map((args) => args.join(' ')).join('\n');

let home: string;

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  home = mkdtempSync(join(tmpdir(), 'pan-7054-'));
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
});

afterEach(() => {
  expect(mocks.execFileSync).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe('pan restart --full', () => {
  it('starts Herdr before the approval wait, restarts the stack and records success', async () => {
    const order: string[] = [];
    mocks.ensureHerdr.mockImplementation(async () => { order.push('herdr'); return herdr({ running: true }); });
    mocks.waitForRestartApproval.mockImplementation(async () => { order.push('approval'); return { proceed: true, reason: 'claimed', detail: '' }; });
    mocks.stopDashboard.mockImplementation(async () => { order.push('stop'); });

    await restartCommand({ full: true });

    expect(order).toEqual(['herdr', 'approval', 'stop']);
    expect(mocks.ensureHerdr).toHaveBeenCalledWith({ mode: 'up' });
    expect((await readRestartEvents()).map((event) => event.phase)).toEqual(['stopping', 'healthy']);
    expect(printed()).toContain('Stopping the dashboard');
    expect(printed()).toContain('Full stack restarted and healthy');
    expect(process.exitCode).toBeUndefined();
  });

  it('has no CLIProxy stage on Windows while no model has needed it (PAN-8131)', async () => {
    mocks.ensureHerdr.mockResolvedValue(herdr({ running: true }));
    await restartCommand({ full: true });
    expect(mocks.restartCliproxy).toHaveBeenCalledTimes(1);

    mocks.cliproxyWaitsForModel.mockReturnValueOnce(true);
    await restartCommand({ full: true });
    expect(mocks.restartCliproxy).toHaveBeenCalledTimes(1);
    expect((await readRestartEvents()).at(-1)).toMatchObject({ success: true, phase: 'healthy' });
  });

  it('restarts the rest and ends with a clear error when Herdr does not come back', async () => {
    mocks.ensureHerdr.mockResolvedValue(herdr({ running: false, reason: 'session socket did not appear within 10s' }));

    await restartCommand({ full: true });

    expect(mocks.ensureHerdr).toHaveBeenCalledTimes(2);
    expect(mocks.waitForDashboardHealth).toHaveBeenCalled();
    expect((await readRestartEvents()).at(-1)).toMatchObject({ success: false, phase: 'failed', error: expect.stringContaining('[herdr] Herdr session server not running') });
    expect(printed()).toContain('pan doctor');
    expect(process.exitCode).toBe(1);
  });

  it('records success when Herdr came back during the run', async () => {
    mocks.ensureHerdr
      .mockResolvedValueOnce(herdr({ running: false, reason: 'slow' }))
      .mockResolvedValueOnce(herdr({ running: true }));
    await restartCommand({ full: true });
    expect((await readRestartEvents()).at(-1)).toMatchObject({ success: true, phase: 'healthy' });
    expect(process.exitCode).toBeUndefined();
  });

  it('does not call a Herdr that is still to be installed a success', async () => {
    mocks.ensureHerdr.mockResolvedValue({ ...herdr({ running: false }), binary: { action: 'missing' } });
    // Everything the automatic install asks for, whoever runs the tests.
    vi.stubEnv('CI', '');
    vi.stubEnv('VITEST', '');
    vi.stubEnv('OVERDECK_DISABLE_DEACON', undefined);
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    await restartCommand({ full: true });
    expect((await readRestartEvents()).at(-1)).toMatchObject({ success: false, error: '[herdr] Herdr is not installed yet; the dashboard installs it when it starts' });
    expect(process.exitCode).toBe(1);
  });

  it('bounds the approval wait, touches nothing and records why it ended', async () => {
    mocks.waitForRestartApproval.mockResolvedValue({ proceed: false, reason: 'timed-out', detail: 'nobody approved the restart within 10 minutes' });

    await restartCommand({ full: true });

    expect(mocks.waitForRestartApproval).toHaveBeenCalledWith(expect.objectContaining({ kind: 'restart' }), { maxWaitMs: FULL_RESTART_APPROVAL_LIMIT_MS });
    expect(mocks.stopDashboard).not.toHaveBeenCalled();
    expect(await readRestartEvents()).toEqual([expect.objectContaining({ success: false, error: 'nobody approved the restart within 10 minutes' })]);
    expect(printed()).toContain('pan restart --full --now');
    expect(process.exitCode).toBe(1);
  });

  it('a dashboard-only restart keeps the unlimited wait and never touches Herdr', async () => {
    mocks.waitForRestartApproval.mockResolvedValue({ proceed: false, reason: 'satisfied', detail: 'done' });
    await restartCommand({ dashboard: true });
    expect(mocks.waitForRestartApproval).toHaveBeenCalledWith(expect.anything(), {});
    expect(mocks.ensureHerdr).not.toHaveBeenCalled();
  });

  it('ends a stage that hangs, records it and exits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.stopDashboard.mockReturnValue(new Promise(() => undefined));

    const done = restartCommand({ full: true });
    await eventually(() => expect(mocks.stopDashboard).toHaveBeenCalled(), { advanceFakeTimers: false });
    await vi.advanceTimersByTimeAsync(FULL_RESTART_STAGE_LIMIT_MS.stopDashboard);
    await done;

    expect((await readRestartEvents()).at(-1)).toMatchObject({ success: false, error: '[dashboard] "Stopping the dashboard" did not finish within 60s' });
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('records a refusal while the restart hold is active', async () => {
    const { writeRestartHold } = await import('../../../lib/restart-hold.js');
    await writeRestartHold({ reason: 'demo', who: 'op', setAt: new Date().toISOString() });
    await restartCommand({ full: true });
    expect(mocks.ensureHerdr).not.toHaveBeenCalled();
    expect(await readRestartEvents()).toEqual([expect.objectContaining({ success: false, error: 'refused: the operator restart hold is active' })]);
  });

  it('records an interruption before it exits, and stops listening afterwards', async () => {
    const exit = vi.fn(async () => undefined as never);
    const before = process.listenerCount('SIGINT');
    const dispose = recordFullRestartInterrupts(Date.now(), exit);
    process.emit('SIGINT', 'SIGINT');
    await eventually(() => expect(exit).toHaveBeenCalledWith(130));
    expect(await readRestartEvents()).toEqual([expect.objectContaining({ success: false, error: 'interrupted by SIGINT' })]);
    dispose();
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
