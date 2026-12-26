/**
 * PAN-7036 WI-4: `pan reload --green`. Every module `reload.ts` imports is
 * mocked here, so the test needs no exec strings — `reload.test.ts` already
 * covers the real build-from-origin path for plain `pan reload`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  reportComposerReloadProgress: vi.fn(async () => undefined),
  activateDashboardDeployment: vi.fn(),
  buildDashboardFromOriginMain: vi.fn(),
  dashboardDeploymentRoots: vi.fn(),
  isAncestorCommit: vi.fn(),
  liveDashboardDeploymentRoots: vi.fn(),
  removeDashboardDeployment: vi.fn(),
  resolveOriginMainSha: vi.fn(),
  runGitAsync: vi.fn(),
  selectDashboardDeploymentRoot: vi.fn(),
  sweepDashboardDeployments: vi.fn(),
  readActiveDashboardBundle: vi.fn(),
  writeActiveDashboardBundle: vi.fn(),
  repointGlobalCliToDeployment: vi.fn(),
  pointCurrentDeployment: vi.fn(),
  redeploySupervisor: vi.fn(),
  writePanCliShims: vi.fn(),
  acquireReloadLock: vi.fn(),
  reloadSupersedeDetail: vi.fn(),
  resolveGreenTarget: vi.fn(),
  recheckGreenTarget: vi.fn(),
  readRunningBuildCommit: vi.fn(),
  readRunningDashboardBootGates: vi.fn(),
  supervisorDeploymentFailure: vi.fn(),
  dashboardServerBootFailure: vi.fn(),
  acquireRestartLock: vi.fn(),
  readRestartLockHolder: vi.fn(),
  readRestartHold: vi.fn(),
  readPlatformConfig: vi.fn(),
  restartDashboard: vi.fn(),
  writeRestartStatus: vi.fn(),
  waitForRestartApproval: vi.fn(),
  refuseNonPrimaryDashboardCwd: vi.fn(),
  resolveBundledServerPath: vi.fn(),
  spawnDashboardDetached: vi.fn(),
  readDevSupervisorMarker: vi.fn(),
  devSupervisorRefusalLines: vi.fn(),
  statSync: vi.fn(),
}));

vi.mock('../../../lib/composer-commands/reload.js', () => ({ reportComposerReloadProgress: mocks.reportComposerReloadProgress }));

vi.mock('../../../lib/deploy/build-from-origin.js', () => ({
  activateDashboardDeployment: mocks.activateDashboardDeployment,
  buildDashboardFromOriginMain: mocks.buildDashboardFromOriginMain,
  dashboardDeploymentRoots: mocks.dashboardDeploymentRoots,
  isAncestorCommit: mocks.isAncestorCommit,
  liveDashboardDeploymentRoots: mocks.liveDashboardDeploymentRoots,
  removeDashboardDeployment: mocks.removeDashboardDeployment,
  resolveOriginMainSha: mocks.resolveOriginMainSha,
  runGitAsync: mocks.runGitAsync,
  selectDashboardDeploymentRoot: mocks.selectDashboardDeploymentRoot,
  sweepDashboardDeployments: mocks.sweepDashboardDeployments,
}));

vi.mock('../../../lib/deploy/active-dashboard-bundle.js', () => ({
  readActiveDashboardBundle: mocks.readActiveDashboardBundle,
  writeActiveDashboardBundle: mocks.writeActiveDashboardBundle,
}));

vi.mock('../../../lib/deploy/global-cli-link.js', () => ({
  repointGlobalCliToDeployment: mocks.repointGlobalCliToDeployment,
}));

vi.mock('../../../lib/deploy/current-deployment.js', () => ({
  pointCurrentDeployment: mocks.pointCurrentDeployment,
}));

vi.mock('../../../lib/deploy/supervisor-redeploy.js', () => ({
  redeploySupervisor: mocks.redeploySupervisor,
}));

vi.mock('../../../lib/pan-cli-shim.js', () => ({
  writePanCliShims: mocks.writePanCliShims,
}));

vi.mock('../../../lib/deploy/reload-supersede.js', () => ({
  acquireReloadLock: mocks.acquireReloadLock,
  reloadSupersedeDetail: mocks.reloadSupersedeDetail,
}));

vi.mock('../../../lib/deploy/green-target.js', () => ({
  resolveGreenTarget: mocks.resolveGreenTarget,
  recheckGreenTarget: mocks.recheckGreenTarget,
}));

vi.mock('../../../lib/deploy/running-boot-gates.js', () => ({
  readRunningBuildCommit: mocks.readRunningBuildCommit,
  readRunningDashboardBootGates: mocks.readRunningDashboardBootGates,
}));

vi.mock('../../../lib/channels/pty-supervisor-locate.js', () => ({
  supervisorDeploymentFailure: mocks.supervisorDeploymentFailure,
}));

vi.mock('../../../lib/deploy/dashboard-bundle-integrity.js', () => ({
  dashboardServerBootFailure: mocks.dashboardServerBootFailure,
}));

vi.mock('../../../lib/restart-lock.js', () => ({
  acquireRestartLock: mocks.acquireRestartLock,
  readRestartLockHolder: mocks.readRestartLockHolder,
}));

vi.mock('../../../lib/restart-hold.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/restart-hold.js')>()),
  readRestartHold: mocks.readRestartHold,
}));

vi.mock('../../../lib/platform-lifecycle.js', () => ({
  readPlatformConfig: mocks.readPlatformConfig,
  restartDashboard: mocks.restartDashboard,
  parseHealthTimeoutMs: (value: string | undefined, defaultMs: number) => {
    if (value === undefined || value === '') return defaultMs;
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--health-timeout must be a positive integer, got ${value}`);
    return n;
  },
  StageError: class StageError extends Error {
    failure: { stage: string; reason: string; recovery?: 'dashboard-left-running' };
    constructor(failure: { stage: string; reason: string; recovery?: 'dashboard-left-running' }) {
      super(`[${failure.stage}] ${failure.reason}`);
      this.failure = failure;
    }
  },
  leavesDashboardRunning: (error: unknown) => (
    (error as { failure?: { recovery?: string } })?.failure?.recovery === 'dashboard-left-running'
  ),
}));

vi.mock('../../../lib/restart-status.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/restart-status.js')>()),
  writeRestartStatus: mocks.writeRestartStatus,
}));

vi.mock('../../../lib/restart-gate-client.js', () => ({
  restartGateRequesterId: (kind: string) => `${kind}:1234`,
  waitForRestartApproval: mocks.waitForRestartApproval,
}));

vi.mock('../restart.js', () => ({
  refuseNonPrimaryDashboardCwd: mocks.refuseNonPrimaryDashboardCwd,
  resolveBundledServerPath: mocks.resolveBundledServerPath,
  spawnDashboardDetached: mocks.spawnDashboardDetached,
}));

vi.mock('../../../lib/dev-supervisor.js', () => ({
  readDevSupervisorMarker: mocks.readDevSupervisorMarker,
  devSupervisorRefusalLines: mocks.devSupervisorRefusalLines,
}));

vi.mock('fs', async (importActual) => ({
  ...(await importActual<typeof import('fs')>()),
  statSync: mocks.statSync,
}));

import { reloadCommand } from '../reload.js';

const REPO_ROOT = '/repo';
const TIP_SHA = '1111111111111111111111111111111111111111';
const GREEN_SHA = '2222222222222222222222222222222222222222';

function fakeLock() {
  return { refresh: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };
}

describe('pan reload --green', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    delete process.env.OVERDECK_AGENT_ID;
    delete process.env.OVERDECK_RESTART_INITIATOR;
    delete process.env.OVERDECK_ISSUE_ID;
    vi.spyOn(process, 'cwd').mockReturnValue(REPO_ROOT);
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    mocks.readRestartHold.mockResolvedValue(null);
    mocks.readDevSupervisorMarker.mockReturnValue(null);
    mocks.refuseNonPrimaryDashboardCwd.mockReturnValue(false);
    mocks.runGitAsync.mockResolvedValue({ stdout: `${REPO_ROOT}\n`, stderr: '' });
    mocks.resolveOriginMainSha.mockResolvedValue(TIP_SHA);
    mocks.isAncestorCommit.mockResolvedValue(true);
    mocks.readPlatformConfig.mockReturnValue({
      dashboardPort: 3010, dashboardApiPort: 3011, traefikEnabled: false,
      traefikDomain: 'overdeck.localhost', traefikDir: '/tmp/traefik',
    });
    mocks.acquireReloadLock.mockResolvedValue({ kind: 'acquired', lock: fakeLock() });
    mocks.recheckGreenTarget.mockResolvedValue(null);
    mocks.readActiveDashboardBundle.mockReturnValue(null);
    mocks.dashboardDeploymentRoots.mockReturnValue(['/gen-a', '/gen-b']);
    mocks.sweepDashboardDeployments.mockResolvedValue(undefined);
    mocks.liveDashboardDeploymentRoots.mockResolvedValue([]);
    mocks.selectDashboardDeploymentRoot.mockReturnValue('/gen-a');
    mocks.buildDashboardFromOriginMain.mockResolvedValue({ deployRoot: '/gen-a', serverPath: '/gen-a/dist/dashboard/server.js', builtSha: GREEN_SHA });
    mocks.statSync.mockReturnValue({ mtimeMs: 1 });
    mocks.supervisorDeploymentFailure.mockReturnValue(null);
    mocks.dashboardServerBootFailure.mockReturnValue(null);
    mocks.writeActiveDashboardBundle.mockResolvedValue(undefined);
    mocks.activateDashboardDeployment.mockResolvedValue({ commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined) });
    mocks.waitForRestartApproval.mockResolvedValue({ proceed: true, reason: 'ungated', detail: 'no gate in tests' });
    mocks.readRunningDashboardBootGates.mockResolvedValue({ gates: null, reason: 'no dashboard in tests' });
    mocks.restartDashboard.mockResolvedValue({ ownershipVerified: true, spawnedPid: 1234 });
    mocks.writeRestartStatus.mockResolvedValue(undefined);
    mocks.repointGlobalCliToDeployment.mockResolvedValue({ status: 'absent' });
    mocks.writePanCliShims.mockResolvedValue({ status: 'written', dir: '/tmp/cli-bin' });
    mocks.pointCurrentDeployment.mockResolvedValue(undefined);
    mocks.redeploySupervisor.mockResolvedValue({ kind: 'restarted', manager: 'systemd', buildCommit: GREEN_SHA });
  });

  it('builds the green commit, not the tip (reload-green.ac1)', async () => {
    mocks.resolveGreenTarget.mockResolvedValue({ kind: 'target', sha: GREEN_SHA, message: `Building ${GREEN_SHA.slice(0, 12)}` });

    await reloadCommand({ green: true });

    expect(mocks.resolveGreenTarget).toHaveBeenCalledWith(
      expect.objectContaining({ repoRoot: REPO_ROOT, originMainSha: TIP_SHA, apiPort: 3011 }),
    );
    expect(mocks.acquireReloadLock).toHaveBeenCalledWith(GREEN_SHA, expect.anything());
    expect(mocks.buildDashboardFromOriginMain).toHaveBeenCalledWith(REPO_ROOT, expect.objectContaining({ targetSha: GREEN_SHA }));
    expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('changes nothing when no newer commit passed CI (reload-green.ac2)', async () => {
    mocks.resolveGreenTarget.mockResolvedValue({ kind: 'unchanged', message: 'Nothing to deploy: the dashboard already runs the tip of origin/main.' });

    await reloadCommand({ green: true });

    expect(mocks.acquireReloadLock).not.toHaveBeenCalled();
    expect(mocks.buildDashboardFromOriginMain).not.toHaveBeenCalled();
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(mocks.reportComposerReloadProgress).toHaveBeenLastCalledWith('unchanged', undefined, undefined);
  });

  it('refuses with exit 1 when the CI state is unknown, without building the tip (reload-green.ac3)', async () => {
    mocks.resolveGreenTarget.mockRejectedValue(new Error('this repository has no ci.yml workflow, so no commit can be green'));

    await reloadCommand({ green: true });

    expect(mocks.acquireReloadLock).not.toHaveBeenCalled();
    expect(mocks.buildDashboardFromOriginMain).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      error: expect.stringContaining('this repository has no ci.yml workflow'),
      reason: 'green-target-unknown',
    }));
    expect(process.exitCode).toBe(1);
  });

  it('checks again after taking the lock and stops when the target may no longer be built (reload-green.ac4)', async () => {
    mocks.resolveGreenTarget.mockResolvedValue({ kind: 'target', sha: GREEN_SHA, message: `Building ${GREEN_SHA.slice(0, 12)}` });
    const lock = fakeLock();
    mocks.acquireReloadLock.mockResolvedValue({ kind: 'acquired', lock });
    mocks.recheckGreenTarget.mockResolvedValue(`Nothing to deploy: ${GREEN_SHA.slice(0, 12)} is no longer known to have passed CI.`);

    await reloadCommand({ green: true });

    expect(mocks.recheckGreenTarget).toHaveBeenCalledWith(
      expect.objectContaining({ repoRoot: REPO_ROOT, apiPort: 3011 }),
      GREEN_SHA,
    );
    expect(mocks.buildDashboardFromOriginMain).not.toHaveBeenCalled();
    expect(lock.release).toHaveBeenCalledTimes(1);
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).not.toHaveBeenCalled();
    expect(mocks.reportComposerReloadProgress).toHaveBeenLastCalledWith('unchanged', undefined, undefined);
  });

  it('fails with exit 1 and releases the lock when the second check cannot be answered', async () => {
    mocks.resolveGreenTarget.mockResolvedValue({ kind: 'target', sha: GREEN_SHA, message: `Building ${GREEN_SHA.slice(0, 12)}` });
    const lock = fakeLock();
    mocks.acquireReloadLock.mockResolvedValue({ kind: 'acquired', lock });
    mocks.recheckGreenTarget.mockRejectedValue(new Error('the running dashboard did not report its build, so --green cannot tell what is newer'));

    await reloadCommand({ green: true });

    expect(mocks.buildDashboardFromOriginMain).not.toHaveBeenCalled();
    expect(lock.release).toHaveBeenCalledTimes(1);
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(expect.objectContaining({ success: false, reason: 'green-target-unknown' }));
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ['build', () => mocks.buildDashboardFromOriginMain.mockRejectedValue(new Error('tsdown failed')), 'tsdown failed'],
    ['restart', () => mocks.restartDashboard.mockRejectedValue(new Error('health check timed out')), 'health check timed out'],
  ])('a failed --green %s keeps the plain reload failure (PAN-7173)', async (_step, fail, cause) => {
    mocks.resolveGreenTarget.mockResolvedValue({ kind: 'target', sha: GREEN_SHA, message: `Building ${GREEN_SHA.slice(0, 12)}` });
    fail();

    await reloadCommand({ green: true });

    const recorded = mocks.writeRestartStatus.mock.calls.at(-1)?.[0];
    expect(recorded).toMatchObject({ success: false, error: expect.stringContaining(cause) });
    expect(recorded.reason).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it('refuses --green with --skip-build (reload-green.ac6)', async () => {
    await reloadCommand({ green: true, skipBuild: true });

    expect(process.exitCode).toBe(2);
    expect(mocks.acquireReloadLock).not.toHaveBeenCalled();
    expect(mocks.resolveGreenTarget).not.toHaveBeenCalled();
  });

  it('refuses --green while pan dev owns the dashboard, and sends no signal (reload-green.ac6)', async () => {
    mocks.readDevSupervisorMarker.mockReturnValue({ pid: 424242, dashboardPort: 3010, apiPort: 3011, startedAt: '2026-06-07T00:00:00.000Z' });

    await reloadCommand({ green: true });

    expect(process.exitCode).toBe(2);
    expect(process.kill).not.toHaveBeenCalled();
    expect(mocks.acquireRestartLock).not.toHaveBeenCalled();
    expect(mocks.resolveGreenTarget).not.toHaveBeenCalled();
  });

  it('without --green builds the tip and never asks for a green target (reload-green.ac5)', async () => {
    await reloadCommand({});

    expect(mocks.resolveGreenTarget).not.toHaveBeenCalled();
    expect(mocks.recheckGreenTarget).not.toHaveBeenCalled();
    expect(mocks.acquireReloadLock).toHaveBeenCalledWith(TIP_SHA, expect.anything());
    expect(mocks.buildDashboardFromOriginMain).toHaveBeenCalledWith(REPO_ROOT, expect.objectContaining({ targetSha: TIP_SHA }));
  });
});
