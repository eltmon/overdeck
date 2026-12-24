import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  reportComposerReloadProgress: vi.fn(async () => undefined),
  acquireRestartLock: vi.fn(),
  readRestartLockHolder: vi.fn(),
  readPlatformConfig: vi.fn(),
  restartDashboard: vi.fn(),
  stopDashboard: vi.fn(),
  writeRestartStatus: vi.fn(),
  refuseNonPrimaryDashboardCwd: vi.fn(),
  resolveBundledServerPath: vi.fn(),
  resolvePrimaryDashboardIdentity: vi.fn(),
  spawnDashboardDetached: vi.fn(),
  findBuildLauncher: vi.fn(),
  startWithBuildLauncher: vi.fn(),
  exec: vi.fn(),
  spawn: vi.fn(),
  statSync: vi.fn(),
  fsAccess: vi.fn(),
  fsReaddir: vi.fn(),
  fsRm: vi.fn(),
  fsCp: vi.fn(),
  fsRename: vi.fn(),
  fsSymlink: vi.fn(),
  readDevSupervisorMarker: vi.fn(),
  devSupervisorRefusalLines: vi.fn(),
  readActiveDashboardBundle: vi.fn(),
  writeActiveDashboardBundle: vi.fn(),
  fsMkdir: vi.fn(),
  supervisorDeploymentFailure: vi.fn(),
  dashboardServerBootFailure: vi.fn(),
  waitForRestartApproval: vi.fn(),
  readRunningDashboardBootGates: vi.fn(),
  readRunningBuildCommit: vi.fn(),
  repointGlobalCliToDeployment: vi.fn(),
  acquireReloadLock: vi.fn(),
  reloadSupersedeDetail: vi.fn(),
  readRestartHold: vi.fn(),
  writePanCliShims: vi.fn(),
  pointCurrentDeployment: vi.fn(),
  redeploySupervisor: vi.fn(),
}));

vi.mock('../../../lib/composer-commands/reload.js', () => ({ reportComposerReloadProgress: mocks.reportComposerReloadProgress }));

// reloadCommand refuses to run when a `pan dev` supervisor marker is present.
// Without mocking this, the test outcome depends on whether the host happens to
// have a live `pan dev` session — green in CI, red on a developer's machine.
// Default to "no dev session" so the test is hermetic.
vi.mock('../../../lib/dev-supervisor.js', () => ({
  readDevSupervisorMarker: mocks.readDevSupervisorMarker,
  devSupervisorRefusalLines: mocks.devSupervisorRefusalLines,
}));

vi.mock('../../../lib/deploy/global-cli-link.js', () => ({
  repointGlobalCliToDeployment: mocks.repointGlobalCliToDeployment,
}));

// PAN-5225: without this mock, every test that activates a deployment would
// write the real ~/.overdeck/cli-bin/pan.
vi.mock('../../../lib/pan-cli-shim.js', () => ({
  writePanCliShims: mocks.writePanCliShims,
}));

// PAN-5729: never touch the real deployment link, systemctl or launchctl.
vi.mock('../../../lib/deploy/current-deployment.js', () => ({
  pointCurrentDeployment: mocks.pointCurrentDeployment,
}));
vi.mock('../../../lib/deploy/supervisor-redeploy.js', () => ({
  redeploySupervisor: mocks.redeploySupervisor,
}));

// PAN-3899: reload reads the running dashboard's boot gates over HTTP first.
vi.mock('../../../lib/deploy/running-boot-gates.js', () => ({
  readRunningDashboardBootGates: mocks.readRunningDashboardBootGates,
  readRunningBuildCommit: mocks.readRunningBuildCommit,
}));

// PAN-4888: the supersede protocol owns the reload lock; its own tests cover it.
vi.mock('../../../lib/deploy/reload-supersede.js', () => ({
  acquireReloadLock: mocks.acquireReloadLock,
  reloadSupersedeDetail: mocks.reloadSupersedeDetail,
}));

// PAN-5007: the operator restart hold is read from ~/.overdeck; the tests set it.
vi.mock('../../../lib/restart-hold.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/restart-hold.js')>()),
  readRestartHold: mocks.readRestartHold,
}));

vi.mock('../../../lib/restart-lock.js', () => ({
  acquireRestartLock: mocks.acquireRestartLock,
  readRestartLockHolder: mocks.readRestartLockHolder,
}));

vi.mock('../../../lib/channels/pty-supervisor-locate.js', () => ({
  supervisorDeploymentFailure: mocks.supervisorDeploymentFailure,
}));

vi.mock('../../../lib/deploy/dashboard-bundle-integrity.js', () => ({
  dashboardServerBootFailure: mocks.dashboardServerBootFailure,
}));

vi.mock('../../../lib/deploy/active-dashboard-bundle.js', () => ({
  readActiveDashboardBundle: mocks.readActiveDashboardBundle,
  writeActiveDashboardBundle: mocks.writeActiveDashboardBundle,
}));

vi.mock('../../../lib/platform-lifecycle.js', () => ({
  readPlatformConfig: mocks.readPlatformConfig,
  restartDashboard: mocks.restartDashboard,
  stopDashboard: mocks.stopDashboard,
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

vi.mock('../../../lib/restart-status.js', () => ({
  writeRestartStatus: mocks.writeRestartStatus,
}));

// The restart-approval gate (PAN-3729) polls the dashboard over HTTP. Mock it so
// these tests never reach the network and never wait on a real poll interval.
vi.mock('../../../lib/restart-gate-client.js', () => ({
  restartGateRequesterId: (kind: string) => `${kind}:1234`,
  waitForRestartApproval: mocks.waitForRestartApproval,
}));

vi.mock('../build-launcher.js', () => ({
  findBuildLauncher: mocks.findBuildLauncher,
  startWithBuildLauncher: mocks.startWithBuildLauncher,
}));

vi.mock('../restart.js', () => ({
  refuseNonPrimaryDashboardCwd: mocks.refuseNonPrimaryDashboardCwd,
  resolveBundledServerPath: mocks.resolveBundledServerPath,
  resolvePrimaryDashboardIdentity: mocks.resolvePrimaryDashboardIdentity,
  spawnDashboardDetached: mocks.spawnDashboardDetached,
}));

vi.mock('child_process', () => {
  const exec = mocks.exec as typeof mocks.exec & { [promisify.custom]?: unknown };
  exec[promisify.custom] = (command: string, options: { cwd?: string }) => mocks.exec(command, options);
  return {
    exec,
    spawn: mocks.spawn,
  };
});

vi.mock('fs', async (importActual) => ({
  ...(await importActual<typeof import('fs')>()),
  promises: {
    ...(await importActual<typeof import('fs')>()).promises,
    access: mocks.fsAccess,
    readdir: mocks.fsReaddir,
    mkdir: mocks.fsMkdir,
    rm: mocks.fsRm,
    cp: mocks.fsCp,
    rename: mocks.fsRename,
    symlink: mocks.fsSymlink,
  },
  statSync: mocks.statSync,
}));

import { reloadCommand } from '../reload.js';

// reloadCommand spawns `bun install` then `npm run build`. Let tests set each
// step's exit code independently; default both to success.
function mockSpawnExits(opts: { install?: number; build?: number } = {}): void {
  mocks.spawn.mockImplementation((command: string, args: string[]) => {
    const child = new EventEmitter();
    const isBuild = command === 'npm' && args[0] === 'run' && args[1] === 'build';
    const code = isBuild ? (opts.build ?? 0) : (opts.install ?? 0);
    process.nextTick(() => child.emit('close', code));
    return child;
  });
}

function mockExecByCommand(handlers: Record<string, Array<{ stdout?: string; code?: number; stderr?: string }>>): void {
  const remaining = new Map(Object.entries(handlers).map(([command, results]) => [command, [...results]]));
  mocks.exec.mockImplementation(async (command: string) => {
    const queue = remaining.get(command);
    const result = queue?.shift();
    if (!result) {
      throw new Error(`Unexpected exec command: ${command}`);
    }
    if (typeof result.code === 'number' && result.code !== 0) {
      const error = new Error(result.stderr || `Command failed: ${command}`) as Error & { code: number; stderr?: string };
      error.code = result.code;
      error.stderr = result.stderr;
      throw error;
    }
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  });
}

const DEFAULT_REPO_ROOT = '/repo';
const TEST_OVERDECK_HOME = '/overdeck-home';
const DEFAULT_BUILD_WORKTREE = `${TEST_OVERDECK_HOME}/deployments/dashboard/.pan-reload-generation-a`;
const ALTERNATE_BUILD_WORKTREE = `${TEST_OVERDECK_HOME}/deployments/dashboard/.pan-reload-generation-b`;
const DEFAULT_ORIGIN_MAIN_SHA = '1111111111111111111111111111111111111111';

const originalAgentId = process.env.OVERDECK_AGENT_ID;
const originalRestartInitiator = process.env.OVERDECK_RESTART_INITIATOR;
const originalIssueId = process.env.OVERDECK_ISSUE_ID;
const originalHome = process.env.HOME;
const originalPath = process.env.PATH;
const originalOverdeckHome = process.env.OVERDECK_HOME;

function restoreEnv(): void {
  if (originalAgentId === undefined) delete process.env.OVERDECK_AGENT_ID;
  else process.env.OVERDECK_AGENT_ID = originalAgentId;
  if (originalRestartInitiator === undefined) delete process.env.OVERDECK_RESTART_INITIATOR;
  else process.env.OVERDECK_RESTART_INITIATOR = originalRestartInitiator;
  if (originalIssueId === undefined) delete process.env.OVERDECK_ISSUE_ID;
  else process.env.OVERDECK_ISSUE_ID = originalIssueId;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
}

describe('reloadCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findBuildLauncher.mockResolvedValue(null);
    process.exitCode = undefined;
    delete process.env.OVERDECK_AGENT_ID;
    delete process.env.OVERDECK_RESTART_INITIATOR;
    delete process.env.OVERDECK_ISSUE_ID;
    process.env.HOME = '/home/test';
    process.env.PATH = '/usr/bin:/bin';
    process.env.OVERDECK_HOME = TEST_OVERDECK_HOME;
    vi.spyOn(process, 'cwd').mockReturnValue('/repo');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.acquireRestartLock.mockResolvedValue({
      refresh: vi.fn(() => Promise.resolve()),
      release: vi.fn(() => Promise.resolve()),
    });
    mocks.readRestartLockHolder.mockResolvedValue(null);
    mocks.readRestartHold.mockResolvedValue(null);
    mocks.acquireReloadLock.mockResolvedValue({
      kind: 'acquired',
      lock: {
        refresh: vi.fn(() => Promise.resolve()),
        release: vi.fn(() => Promise.resolve()),
      },
    });
    mocks.reloadSupersedeDetail.mockResolvedValue(null);
    mocks.readRunningBuildCommit.mockResolvedValue(null);
    mocks.readPlatformConfig.mockReturnValue({
      dashboardPort: 3010,
      dashboardApiPort: 3011,
      traefikEnabled: false,
      traefikDomain: 'overdeck.localhost',
      traefikDir: '/tmp/traefik',
    });
    mocks.restartDashboard.mockResolvedValue({ ownershipVerified: true, spawnedPid: 1234 });
    mocks.writeRestartStatus.mockResolvedValue(undefined);
    mocks.refuseNonPrimaryDashboardCwd.mockReturnValue(false);
    mocks.resolveBundledServerPath.mockReturnValue('/tmp/server.js');
    mocks.resolvePrimaryDashboardIdentity.mockReturnValue({ repoRoot: '/repo', mode: 'primary' });
    mocks.readDevSupervisorMarker.mockReturnValue(null);
    mocks.devSupervisorRefusalLines.mockReturnValue([]);
    mocks.readActiveDashboardBundle.mockReturnValue(null);
    mocks.writeActiveDashboardBundle.mockResolvedValue(undefined);
    mocks.supervisorDeploymentFailure.mockReturnValue(null);
    mocks.dashboardServerBootFailure.mockReturnValue(null);
    mocks.waitForRestartApproval.mockResolvedValue({ proceed: true, reason: 'ungated', detail: 'no gate in tests' });
    mocks.readRunningDashboardBootGates.mockResolvedValue({ gates: null, reason: 'no dashboard in tests' });
    mocks.repointGlobalCliToDeployment.mockResolvedValue({ status: 'absent' });
    mocks.writePanCliShims.mockResolvedValue({ status: 'written', dir: '/tmp/cli-bin' });
    mocks.pointCurrentDeployment.mockResolvedValue(undefined);
    mocks.redeploySupervisor.mockResolvedValue({ kind: 'restarted', manager: 'systemd', buildCommit: DEFAULT_ORIGIN_MAIN_SHA });
    mocks.fsAccess.mockImplementation(async (path: string) => {
      if (path === '/usr/bin/bun') return;
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    });
    mocks.fsReaddir.mockResolvedValue([]);
    mocks.fsMkdir.mockResolvedValue(undefined);
    mocks.fsRm.mockResolvedValue(undefined);
    mocks.fsCp.mockResolvedValue(undefined);
    mocks.fsRename.mockResolvedValue(undefined);
    mocks.fsSymlink.mockResolvedValue(undefined);
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: `${DEFAULT_REPO_ROOT}\n` }],
      "git 'fetch' 'origin' 'main'": [{ stdout: '' }],
      "git 'status' '--porcelain'": [{ stdout: '' }],
      "git 'rev-parse' 'HEAD'": [{ stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n` }],
      "git 'rev-parse' 'origin/main'": [{ stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n` }],
      "git 'worktree' 'prune'": [{ stdout: '' }],
      [`git 'worktree' 'add' '--detach' '${DEFAULT_BUILD_WORKTREE}' '${DEFAULT_ORIGIN_MAIN_SHA}'`]: [{ stdout: '' }],
      [`git 'worktree' 'remove' '--force' '${DEFAULT_BUILD_WORKTREE}'`]: [{ stdout: '' }],
    });
  });

  afterEach(() => {
    restoreEnv();
    process.exitCode = undefined;
  });

  it('signals a running pan dev supervisor (SIGUSR2) instead of refusing or restarting (PAN-1662)', async () => {
    mocks.readDevSupervisorMarker.mockReturnValue({
      pid: 424242,
      dashboardPort: 3010,
      apiPort: 3011,
      startedAt: '2026-06-07T00:00:00.000Z',
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    await reloadCommand({});

    expect(mocks.acquireRestartLock).toHaveBeenCalledWith('pan reload');
    expect(killSpy).toHaveBeenCalledWith(424242, 'SIGUSR2');
    // It signals the dev supervisor to hot-restart in place — it must NOT run a
    // production restart or refuse with a non-zero exit code.
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();

    killSpy.mockRestore();
  });

  it('refuses to signal pan dev when the restart lock is already held', async () => {
    mocks.readDevSupervisorMarker.mockReturnValue({
      pid: 424242,
      dashboardPort: 3010,
      apiPort: 3011,
      startedAt: '2026-06-07T00:00:00.000Z',
    });
    mocks.acquireRestartLock.mockResolvedValue(null);
    mocks.readRestartLockHolder.mockResolvedValue({ pid: 777777, caller: 'pan reload', ts: Date.now() });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    await reloadCommand({});

    expect(killSpy).not.toHaveBeenCalled();
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.stringContaining('restart in progress') }),
    );
    expect(process.exitCode).toBe(2);

    killSpy.mockRestore();
  });

  it('refuses the detached path when the restart lock is already held', async () => {
    mocks.acquireReloadLock.mockResolvedValue({
      kind: 'refused',
      message: 'restart in progress (held by PID 777777 (pan restart))',
    });

    await reloadCommand({});

    expect(mocks.acquireReloadLock).toHaveBeenCalledWith(DEFAULT_ORIGIN_MAIN_SHA, expect.objectContaining({
      isAncestor: expect.any(Function),
    }));
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: 'restart in progress (held by PID 777777 (pan restart))' }),
    );
    expect(process.exitCode).toBe(2);
  });

  it('signals pan dev without fetching origin, even when fetch would fail', async () => {
    mocks.readDevSupervisorMarker.mockReturnValue({
      pid: 424242,
      dashboardPort: 3010,
      apiPort: 3011,
      startedAt: '2026-06-07T00:00:00.000Z',
    });
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: '/repo\n' }],
      "git 'fetch' 'origin' 'main'": [{ code: 128, stderr: 'fetch failed' }],
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    await reloadCommand({});

    expect(killSpy).toHaveBeenCalledWith(424242, 'SIGUSR2');
    expect(mocks.acquireReloadLock).not.toHaveBeenCalled();
    expect(mocks.exec).not.toHaveBeenCalledWith("git 'fetch' 'origin' 'main'", expect.anything());
    expect(process.exitCode).toBeUndefined();

    killSpy.mockRestore();
  });

  describe('operator restart hold (PAN-5007)', () => {
    const HOLD = { reason: 'live three-machine check', who: 'operator', setAt: '2026-11-04T10:35:00.000Z' };

    it('refuses with exit 1 before building, locking or waiting while a hold is active', async () => {
      mocks.readRestartHold.mockResolvedValue(HOLD);

      await reloadCommand({});

      expect(process.exitCode).toBe(1);
      expect(mocks.acquireReloadLock).not.toHaveBeenCalled();
      expect(mocks.exec).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.waitForRestartApproval).not.toHaveBeenCalled();
      expect(mocks.restartDashboard).not.toHaveBeenCalled();
      const errors = vi.mocked(console.error).mock.calls.map(([message]) => String(message)).join('\n');
      expect(errors).toContain('live three-machine check');
      expect(errors).toContain('pan restart release');
      expect(mocks.writeRestartStatus).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: 'restart hold active: live three-machine check',
      }));
    });

    it('refuses the pan dev hot-restart too, without signalling it', async () => {
      mocks.readRestartHold.mockResolvedValue(HOLD);
      mocks.readDevSupervisorMarker.mockReturnValue({ pid: 424242, dashboardPort: 3010, apiPort: 3011 });
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

      await reloadCommand({});

      expect(process.exitCode).toBe(1);
      expect(killSpy).not.toHaveBeenCalled();
      expect(mocks.acquireRestartLock).not.toHaveBeenCalled();
      killSpy.mockRestore();
    });

    it('proceeds once the hold is released', async () => {
      mocks.readRestartHold.mockResolvedValue(HOLD);
      await reloadCommand({});
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      mocks.readRestartHold.mockResolvedValue(null);
      mocks.acquireReloadLock.mockResolvedValue({
        kind: 'covered',
        holder: { pid: 555, ts: Date.now(), caller: 'pan reload', targetSha: DEFAULT_ORIGIN_MAIN_SHA, supersedable: true },
      });
      await reloadCommand({});

      expect(mocks.acquireReloadLock).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBeUndefined();
    });
  });

  it('exits 0 without building when a covering reload is already waiting', async () => {
    mocks.acquireReloadLock.mockResolvedValue({
      kind: 'covered',
      holder: { pid: 555, ts: Date.now(), caller: 'pan reload', targetSha: DEFAULT_ORIGIN_MAIN_SHA, supersedable: true },
    });

    await reloadCommand({});

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).not.toHaveBeenCalled();
    expect(mocks.waitForRestartApproval).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    const messages = vi.mocked(console.log).mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => message.includes('PID 555') && message.includes('nothing to add'))).toBe(true);
  });

  it('builds the target SHA it resolved before taking the lock', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mockSpawnExits();

    await reloadCommand({});

    const resolveIndex = mocks.exec.mock.calls.findIndex(([command]) => command === "git 'rev-parse' 'origin/main'");
    expect(resolveIndex).toBeGreaterThanOrEqual(0);
    expect(mocks.exec.mock.invocationCallOrder[resolveIndex])
      .toBeLessThan(mocks.acquireReloadLock.mock.invocationCallOrder[0]!);
    expect(mocks.acquireReloadLock).toHaveBeenCalledWith(DEFAULT_ORIGIN_MAIN_SHA, expect.anything());
    expect(mocks.exec).toHaveBeenCalledWith(
      `git 'worktree' 'add' '--detach' '${DEFAULT_BUILD_WORKTREE}' '${DEFAULT_ORIGIN_MAIN_SHA}'`,
      expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }),
    );
    // The pinned build fetches once (to resolve the target), not again inside the build.
    expect(mocks.exec.mock.calls.filter(([command]) => command === "git 'fetch' 'origin' 'main'")).toHaveLength(1);
  });

  it('reloads for an agent initiator without consulting a deploy gate', async () => {
    process.env.OVERDECK_AGENT_ID = 'agent-pan-2772';

    await reloadCommand({ skipBuild: true });

    expect(mocks.acquireReloadLock).toHaveBeenCalledWith(undefined, expect.anything());
    expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
  });

  it('persists the deploy initiator and stopping phase before restarting', async () => {
    process.env.OVERDECK_RESTART_INITIATOR = 'deploy-patrol';

    await reloadCommand({ skipBuild: true });

    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(expect.objectContaining({
      trigger: 'pan reload',
      success: false,
      phase: 'stopping',
      initiator: 'deploy-patrol',
    }));
    const stoppingCall = mocks.writeRestartStatus.mock.invocationCallOrder[0];
    const restartCall = mocks.restartDashboard.mock.invocationCallOrder[0];
    expect(stoppingCall).toBeLessThan(restartCall);
  });

  it('warns that a proceeding agent reload disconnects live sessions', async () => {
    process.env.OVERDECK_AGENT_ID = 'agent-pan-2772';

    await reloadCommand({ skipBuild: true });

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(
      'disconnect every live conversation and terminal until clients reconnect',
    ));
  });

  it('runs bun install before the build, then restartDashboard, on success', async () => {
    mocks.statSync
      .mockReturnValueOnce({ mtimeMs: 1000 })
      .mockReturnValueOnce({ mtimeMs: 2000 });
    mockSpawnExits();

    await reloadCommand({});

    // Deps are installed before the build so a rebase-added runtime dep can't
    // produce a server bundle that boot-crashes (ERR_MODULE_NOT_FOUND).
    expect(mocks.exec).toHaveBeenCalledWith("git 'rev-parse' '--show-toplevel'", expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }));
    expect(mocks.exec).toHaveBeenCalledWith("git 'fetch' 'origin' 'main'", expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }));
    expect(mocks.exec).toHaveBeenCalledWith("git 'worktree' 'prune'", expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }));
    expect(mocks.exec).toHaveBeenCalledWith(
      `git 'worktree' 'add' '--detach' '${DEFAULT_BUILD_WORKTREE}' '${DEFAULT_ORIGIN_MAIN_SHA}'`,
      expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }),
    );
    expect(mocks.spawn).toHaveBeenCalledWith('/usr/bin/bun', ['install'], expect.objectContaining({ cwd: DEFAULT_BUILD_WORKTREE, stdio: 'inherit' }));
    expect(mocks.spawn).toHaveBeenCalledWith('npm', ['run', 'build'], expect.objectContaining({ cwd: DEFAULT_BUILD_WORKTREE, stdio: 'inherit' }));
    const installOrder = mocks.spawn.mock.calls.findIndex(([c]) => c === '/usr/bin/bun');
    const buildOrder = mocks.spawn.mock.calls.findIndex(([c, a]) => c === 'npm' && a[1] === 'build');
    expect(installOrder).toBeLessThan(buildOrder);
    expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('qualifies reload success when spawned dashboard ownership was not verified', async () => {
    mocks.restartDashboard.mockResolvedValue({ ownershipVerified: false, spawnedPid: null });

    await reloadCommand({ skipBuild: true });

    const messages = vi.mocked(console.log).mock.calls.map(([message]) => String(message));
    expect(messages.some(message => message.includes('ownership unverified'))).toBe(true);
    expect(messages).not.toContain('✓ Dashboard reloaded and healthy');
  });

  // PAN-3172: the HTTP health check stays green when a generation's
  // node_modules cannot resolve @lydell/node-pty, so the reload printed
  // "healthy" while every new conversation died on a supervisor socket timeout.
  it('fails the reload when the built deployment cannot run the PTY supervisor', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mocks.supervisorDeploymentFailure.mockReturnValue(
      'Deployment cannot resolve @lydell/node-pty from /dist/pty-supervisor.js',
    );
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.supervisorDeploymentFailure).toHaveBeenCalledWith(DEFAULT_BUILD_WORKTREE);
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.exec).toHaveBeenCalledWith(
      `git 'worktree' 'remove' '--force' '${DEFAULT_BUILD_WORKTREE}'`,
      expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }),
    );
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.stringContaining('@lydell/node-pty') }),
    );
    expect(process.exitCode).toBe(1);
  });

  // PAN-3264: the same trap one layer down. A generation whose own externals
  // cannot resolve serves nothing at all — the server dies on
  // ERR_MODULE_NOT_FOUND at boot — so traffic must never move onto it.
  it('fails the reload when the built server bundle cannot resolve its externals', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mocks.dashboardServerBootFailure.mockReturnValue(
      'Deployment cannot resolve effect from /dist/dashboard/server.js',
    );
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.dashboardServerBootFailure).toHaveBeenCalledWith(`${DEFAULT_BUILD_WORKTREE}/dist/dashboard/server.js`);
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.exec).toHaveBeenCalledWith(
      `git 'worktree' 'remove' '--force' '${DEFAULT_BUILD_WORKTREE}'`,
      expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }),
    );
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.stringContaining('effect') }),
    );
    expect(process.exitCode).toBe(1);
  });

  it('keeps a successful restart green when previous deployment cleanup fails', async () => {
    const previousRoot = `${TEST_OVERDECK_HOME}/deployments/dashboard/.pan-reload-build-previous`;
    mocks.readActiveDashboardBundle.mockReturnValue({
      repoRoot: DEFAULT_REPO_ROOT,
      deployRoot: previousRoot,
      serverPath: `${previousRoot}/dist/dashboard/server.js`,
    });
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mocks.fsReaddir.mockResolvedValue(['.pan-reload-build-previous']);
    mocks.fsRm.mockImplementation(async (path: string) => {
      if (path === previousRoot) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: `${DEFAULT_REPO_ROOT}\n` }],
      "git 'fetch' 'origin' 'main'": [{ stdout: '' }],
      "git 'status' '--porcelain'": [{ stdout: '' }],
      "git 'rev-parse' 'HEAD'": [{ stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n` }],
      "git 'rev-parse' 'origin/main'": [{ stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n` }],
      "git 'worktree' 'prune'": [{ stdout: '' }, { stdout: '' }],
      [`git 'worktree' 'add' '--detach' '${DEFAULT_BUILD_WORKTREE}' '${DEFAULT_ORIGIN_MAIN_SHA}'`]: [{ stdout: '' }],
      [`git 'worktree' 'remove' '--force' '${previousRoot}'`]: [{ code: 128 }],
    });
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(process.exitCode).toBeUndefined();
    // PAN-5225: the cli-bin shim comes first on PATH, so it must follow the
    // activated generation alongside the npm-global link.
    expect(mocks.repointGlobalCliToDeployment).toHaveBeenCalledWith(DEFAULT_BUILD_WORKTREE);
    expect(mocks.writePanCliShims).toHaveBeenCalledWith({ root: DEFAULT_BUILD_WORKTREE });
  });

  it('fails the reload when the shim cannot be written', async () => {
    mocks.writePanCliShims.mockResolvedValue({ status: 'error', message: 'EACCES' });
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.stringContaining('pan CLI shim repoint failed') }),
    );
    expect(process.exitCode).toBe(1);
  });

  it('reuses the inactive generation and restores the active generation across repeated restart failures', async () => {
    const activeBundle = {
      repoRoot: DEFAULT_REPO_ROOT,
      deployRoot: DEFAULT_BUILD_WORKTREE,
      serverPath: `${DEFAULT_BUILD_WORKTREE}/dist/dashboard/server.js`,
    };
    let marker = activeBundle;
    mocks.readActiveDashboardBundle.mockImplementation(() => marker);
    mocks.writeActiveDashboardBundle.mockImplementation(async (next: typeof activeBundle | null) => {
      marker = next ?? activeBundle;
    });
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mocks.exec.mockImplementation(async (command: string) => {
      if (command === "git 'rev-parse' '--show-toplevel'") return { stdout: `${DEFAULT_REPO_ROOT}\n`, stderr: '' };
      if (command === "git 'rev-parse' 'HEAD'" || command === "git 'rev-parse' 'origin/main'") {
        return { stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    mocks.restartDashboard.mockRejectedValue(new Error('health failed'));
    mockSpawnExits();

    await reloadCommand({});
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await reloadCommand({});

    const addedRoots = mocks.exec.mock.calls
      .map(([command]) => command as string)
      .filter((command) => command.includes("git 'worktree' 'add'"));
    expect(addedRoots).toEqual([
      `git 'worktree' 'add' '--detach' '${ALTERNATE_BUILD_WORKTREE}' '${DEFAULT_ORIGIN_MAIN_SHA}'`,
      `git 'worktree' 'add' '--detach' '${ALTERNATE_BUILD_WORKTREE}' '${DEFAULT_ORIGIN_MAIN_SHA}'`,
    ]);
    expect(marker).toEqual(activeBundle);
    expect(mocks.fsRm).toHaveBeenCalledWith(ALTERNATE_BUILD_WORKTREE, { recursive: true, force: true });
    expect(mocks.fsRename).toHaveBeenCalledWith(
      `/repo/dist.rollback.${process.pid}`,
      '/repo/dist',
    );
    expect(process.exitCode).toBe(1);
  });

  it('preserves a deployment when the lifecycle leaves its dashboard running after health timeout', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mocks.restartDashboard.mockRejectedValue(Object.assign(new Error('health timed out'), {
      failure: {
        stage: 'dashboard',
        reason: 'health timed out; dashboard left running',
        recovery: 'dashboard-left-running',
      },
    }));
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.writeActiveDashboardBundle).toHaveBeenCalledTimes(1);
    expect(mocks.writeActiveDashboardBundle).toHaveBeenCalledWith({
      repoRoot: DEFAULT_REPO_ROOT,
      deployRoot: DEFAULT_BUILD_WORKTREE,
      serverPath: `${DEFAULT_BUILD_WORKTREE}/dist/dashboard/server.js`,
    });
    expect(mocks.exec).not.toHaveBeenCalledWith(
      `git 'worktree' 'remove' '--force' '${DEFAULT_BUILD_WORKTREE}'`,
      expect.anything(),
    );
    expect(mocks.fsRename).not.toHaveBeenCalledWith(
      `/repo/dist.rollback.${process.pid}`,
      '/repo/dist',
    );
    expect(mocks.fsRm).toHaveBeenCalledWith(
      `/repo/dist.rollback.${process.pid}`,
      { recursive: true, force: true },
    );
    expect(mocks.repointGlobalCliToDeployment).toHaveBeenCalledWith(DEFAULT_BUILD_WORKTREE);
    expect(process.exitCode).toBe(1);
  });

  it('never promotes a build whose new dashboard exited before it became healthy (PAN-3899)', async () => {
    const previousBundle = {
      repoRoot: DEFAULT_REPO_ROOT,
      deployRoot: ALTERNATE_BUILD_WORKTREE,
      serverPath: `${ALTERNATE_BUILD_WORKTREE}/dist/dashboard/server.js`,
    };
    mocks.readActiveDashboardBundle.mockReturnValue(previousBundle);
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    // What restartDashboard throws when the spawned pid is gone: no recovery label.
    mocks.restartDashboard.mockRejectedValue(Object.assign(new Error('health timed out'), {
      failure: {
        stage: 'dashboard',
        reason: 'health timed out; the newly spawned dashboard (pid 4242) exited before it became healthy',
      },
    }));
    mockSpawnExits();

    await reloadCommand({});

    const newRoot = (mocks.writeActiveDashboardBundle.mock.calls[0][0] as { deployRoot: string }).deployRoot;
    expect(newRoot).toBe(DEFAULT_BUILD_WORKTREE);
    expect(mocks.writeActiveDashboardBundle).toHaveBeenLastCalledWith(previousBundle);
    expect(mocks.fsRename).toHaveBeenCalledWith(`/repo/dist.rollback.${process.pid}`, '/repo/dist');
    expect(mocks.repointGlobalCliToDeployment).not.toHaveBeenCalled();
    expect(mocks.writePanCliShims).not.toHaveBeenCalled();
    expect(mocks.fsRm).toHaveBeenLastCalledWith(DEFAULT_BUILD_WORKTREE, { recursive: true, force: true });
    expect(process.exitCode).toBe(1);
  });

  it('restarts when obsolete primary dist cleanup fails after the new dist is installed', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    let oldDistRemovals = 0;
    mocks.fsRm.mockImplementation(async (path: string) => {
      if (path === `/repo/dist.rollback.${process.pid}` && ++oldDistRemovals === 2) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
    });
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(process.exitCode).toBeUndefined();
  });

  it('falls back to ~/.bun/bin/bun when the inherited PATH does not contain bun', async () => {
    process.env.HOME = '/home/service';
    mocks.fsAccess.mockImplementation(async (path: string) => {
      if (path === '/home/service/.bun/bin/bun') return;
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    });
    mocks.statSync
      .mockReturnValueOnce({ mtimeMs: 1000 })
      .mockReturnValueOnce({ mtimeMs: 2000 });
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.fsAccess).toHaveBeenCalledWith('/usr/bin/bun', expect.any(Number));
    expect(mocks.fsAccess).toHaveBeenCalledWith('/bin/bun', expect.any(Number));
    expect(mocks.fsAccess).toHaveBeenCalledWith('/home/service/.bun/bin/bun', expect.any(Number));
    expect(mocks.spawn).toHaveBeenCalledWith(
      '/home/service/.bun/bin/bun',
      ['install'],
      expect.objectContaining({ cwd: DEFAULT_BUILD_WORKTREE, stdio: 'inherit' }),
    );
    expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('reports a clear error when bun is absent from PATH and ~/.bun/bin', async () => {
    process.env.HOME = '/home/service';
    mocks.fsAccess.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mocks.statSync.mockReturnValue({ mtimeMs: 1000 });

    await reloadCommand({});

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      error: expect.stringContaining('bun executable not found in PATH or at /home/service/.bun/bin/bun'),
    }));
    expect(process.exitCode).toBe(1);
  });

  it('aborts without building or restarting when bun install fails', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 1000 });
    mockSpawnExits({ install: 1 });

    await reloadCommand({});

    expect(mocks.spawn).toHaveBeenCalledWith('/usr/bin/bun', ['install'], expect.objectContaining({ stdio: 'inherit' }));
    expect(mocks.spawn).not.toHaveBeenCalledWith('npm', ['run', 'build'], expect.anything());
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.spawnDashboardDetached).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('does not restart or stop the dashboard when the build fails', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 1000 });
    mockSpawnExits({ build: 1 });

    await reloadCommand({});

    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.stopDashboard).not.toHaveBeenCalled();
    expect(mocks.spawnDashboardDetached).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('launches the canonical bundle from its persistent deployment worktree', async () => {
    const repoRoot = '/repo';
    const buildWorktree = DEFAULT_BUILD_WORKTREE;
    const serverPath = `${buildWorktree}/dist/dashboard/server.js`;
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: `${repoRoot}\n` }],
      "git 'fetch' 'origin' 'main'": [{ stdout: '' }],
      "git 'status' '--porcelain'": [{ stdout: '' }],
      "git 'rev-parse' 'HEAD'": [{ stdout: '2222222222222222222222222222222222222222\n' }],
      "git 'rev-parse' 'origin/main'": [{ stdout: '0973c8c0973c8c0973c8c0973c8c0973c8c097\n' }],
      "git 'worktree' 'prune'": [{ stdout: '' }],
      [`git 'worktree' 'add' '--detach' '${buildWorktree}' '0973c8c0973c8c0973c8c0973c8c0973c8c097'`]: [{ stdout: '' }],
    });
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.spawn).toHaveBeenCalledWith('/usr/bin/bun', ['install'], expect.objectContaining({ cwd: buildWorktree }));
    expect(mocks.spawn).toHaveBeenCalledWith('npm', ['run', 'build'], expect.objectContaining({ cwd: buildWorktree }));
    expect(mocks.fsCp).toHaveBeenCalledWith(`${buildWorktree}/dist`, `${repoRoot}/dist.incoming`, { recursive: true });
    expect(mocks.fsSymlink).toHaveBeenCalledWith(
      `${buildWorktree}/node_modules`,
      `${repoRoot}/dist.incoming/node_modules`,
      'dir',
    );
    expect(mocks.fsRename).not.toHaveBeenCalledWith(
      `${repoRoot}/node_modules`,
      expect.stringContaining('node_modules.old'),
    );
    expect(mocks.writeActiveDashboardBundle).toHaveBeenCalledWith({
      repoRoot,
      deployRoot: buildWorktree,
      serverPath,
    });
    expect(mocks.exec).not.toHaveBeenCalledWith(
      `git 'worktree' 'remove' '--force' '${buildWorktree}'`,
      expect.anything(),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('0973c8c'));
    expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
    const spawnFactory = mocks.restartDashboard.mock.calls[0][1] as () => unknown;
    spawnFactory();
    expect(mocks.spawnDashboardDetached).toHaveBeenCalledWith(expect.anything(), {
      bootGates: {
        deacon: { enabled: true, source: 'default' },
        resume: { enabled: true, source: 'default' },
      },
      serverPath,
      repoRoot,
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('lets the new build start its server, and finds its launcher before the old server stops (PAN-7253)', async () => {
    const repoRoot = '/repo';
    const buildWorktree = DEFAULT_BUILD_WORKTREE;
    const serverPath = `${buildWorktree}/dist/dashboard/server.js`;
    mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
    mocks.findBuildLauncher.mockResolvedValue(`${buildWorktree}/dist/dashboard-launcher.js`);
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: `${repoRoot}\n` }],
      "git 'fetch' 'origin' 'main'": [{ stdout: '' }],
      "git 'status' '--porcelain'": [{ stdout: '' }],
      "git 'rev-parse' 'HEAD'": [{ stdout: '2222222222222222222222222222222222222222\n' }],
      "git 'rev-parse' 'origin/main'": [{ stdout: '0973c8c0973c8c0973c8c0973c8c0973c8c097\n' }],
      "git 'worktree' 'prune'": [{ stdout: '' }],
      [`git 'worktree' 'add' '--detach' '${buildWorktree}' '0973c8c0973c8c0973c8c0973c8c0973c8c097'`]: [{ stdout: '' }],
    });
    mockSpawnExits();

    await reloadCommand({ resume: false });

    expect(mocks.findBuildLauncher).toHaveBeenCalledWith(serverPath);
    expect(mocks.findBuildLauncher.mock.invocationCallOrder[0]!).toBeLessThan(mocks.restartDashboard.mock.invocationCallOrder[0]!);
    (mocks.restartDashboard.mock.calls[0][1] as () => unknown)();
    expect(mocks.startWithBuildLauncher).toHaveBeenCalledWith(`${buildWorktree}/dist/dashboard-launcher.js`, {
      bootGates: { deacon: { enabled: true, source: 'default' }, resume: { enabled: false, source: 'flag' } },
      serverPath,
      repoRoot,
    });
    expect(mocks.spawnDashboardDetached).not.toHaveBeenCalled();
  });

  describe('boot gates (PAN-3899)', () => {
    const DEACON_OFF_RESUME_OFF = {
      deacon: { enabled: false, source: 'flag' as const },
      resume: { enabled: false, source: 'flag' as const },
    };
    const originalDisableDeacon = process.env.OVERDECK_DISABLE_DEACON;

    afterEach(() => {
      if (originalDisableDeacon === undefined) delete process.env.OVERDECK_DISABLE_DEACON;
      else process.env.OVERDECK_DISABLE_DEACON = originalDisableDeacon;
    });

    function spawnOptionsOfReload(): Record<string, unknown> {
      const spawnFactory = mocks.restartDashboard.mock.calls[0][1] as () => unknown;
      spawnFactory();
      return mocks.spawnDashboardDetached.mock.calls[0][1] as Record<string, unknown>;
    }

    it('refuses --no-deacon before building or stopping anything', async () => {
      await reloadCommand({ deacon: false });

      expect(process.exitCode).toBe(2);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Refusing `pan reload --no-deacon`'));
      expect(mocks.acquireRestartLock).not.toHaveBeenCalled();
      expect(mocks.acquireReloadLock).not.toHaveBeenCalled();
      expect(mocks.exec).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.readRunningDashboardBootGates).not.toHaveBeenCalled();
      expect(mocks.restartDashboard).not.toHaveBeenCalled();
      expect(mocks.spawnDashboardDetached).not.toHaveBeenCalled();
    });

    it('carries only the resume gate: Deacon stays on even when the running server had it off', async () => {
      mocks.readRunningDashboardBootGates.mockResolvedValue({ gates: DEACON_OFF_RESUME_OFF });

      await reloadCommand({ skipBuild: true });

      expect(mocks.readRunningDashboardBootGates).toHaveBeenCalledWith(3011, '/repo');
      expect(mocks.readRunningDashboardBootGates.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.restartDashboard.mock.invocationCallOrder[0]);
      expect(spawnOptionsOfReload()).toMatchObject({
        bootGates: {
          deacon: { enabled: true, source: 'default' },
          resume: { enabled: false, source: 'flag' },
        },
      });
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining(
        'Boot gates: deacon=on source=default resume=off source=flag',
      ));
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Resume gate carried from the running dashboard'));
      expect(mocks.restartDashboard.mock.calls[0][2]).toMatchObject({
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      });
      expect(process.exitCode).toBeUndefined();
    });

    it('lets explicit --deacon/--resume flags override the carried gate', async () => {
      mocks.readRunningDashboardBootGates.mockResolvedValue({ gates: DEACON_OFF_RESUME_OFF });

      await reloadCommand({ skipBuild: true, deacon: true, resume: true });

      expect(spawnOptionsOfReload()).toMatchObject({
        bootGates: {
          deacon: { enabled: true, source: 'flag' },
          resume: { enabled: true, source: 'flag' },
        },
      });
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining(
        'Boot gates: deacon=on source=flag resume=on source=flag',
      ));
    });

    it('forces Deacon on and says so when the gate read misses, even with OVERDECK_DISABLE_DEACON in the shell', async () => {
      process.env.OVERDECK_DISABLE_DEACON = '1';
      mocks.readRunningDashboardBootGates.mockResolvedValue({ gates: null, reason: 'health timed out' });

      await reloadCommand({ skipBuild: true });

      expect(spawnOptionsOfReload()).toMatchObject({
        bootGates: {
          deacon: { enabled: true, source: 'default' },
          resume: { enabled: true, source: 'default' },
        },
      });
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining(
        "Could not read the running dashboard's resume gate (health timed out); using the default (resume=on)",
      ));
      expect(mocks.restartDashboard.mock.calls[0][2]).toMatchObject({
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      });
      expect(process.exitCode).toBeUndefined();
    });
  });

  it('cleans up the detached worktree and preserves the running server when worktree build fails', async () => {
    const repoRoot = '/repo';
    const buildWorktree = DEFAULT_BUILD_WORKTREE;
    mocks.statSync.mockReturnValue({ mtimeMs: 1000 });
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: `${repoRoot}\n` }],
      "git 'fetch' 'origin' 'main'": [{ stdout: '' }],
      "git 'status' '--porcelain'": [{ stdout: '' }],
      "git 'rev-parse' 'HEAD'": [{ stdout: '2222222222222222222222222222222222222222\n' }],
      "git 'rev-parse' 'origin/main'": [{ stdout: '0973c8c0973c8c0973c8c0973c8c0973c8c097\n' }],
      "git 'worktree' 'prune'": [{ stdout: '' }],
      [`git 'worktree' 'add' '--detach' '${buildWorktree}' '0973c8c0973c8c0973c8c0973c8c0973c8c097'`]: [{ stdout: '' }],
      [`git 'worktree' 'remove' '--force' '${buildWorktree}'`]: [{ stdout: '' }],
    });
    mockSpawnExits({ build: 1 });

    await reloadCommand({});

    expect(mocks.exec).toHaveBeenCalledWith(
      `git 'worktree' 'remove' '--force' '${buildWorktree}'`,
      expect.objectContaining({ cwd: repoRoot }),
    );
    expect(mocks.fsRm).toHaveBeenCalledWith(buildWorktree, { recursive: true, force: true });
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.stringContaining('Build failed') }),
    );
    expect(process.exitCode).toBe(1);
  });

  it('does not restart the dashboard when git fetch fails', async () => {
    mocks.statSync.mockReturnValue({ mtimeMs: 1000 });
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: '/repo\n' }],
      "git 'fetch' 'origin' 'main'": [{ code: 128, stderr: 'fetch failed' }],
    });

    await reloadCommand({});

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.restartDashboard).not.toHaveBeenCalled();
    expect(mocks.writeRestartStatus).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.stringContaining('fetch failed') }),
    );
    expect(mocks.acquireReloadLock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('resolves a workspace cwd to the primary repo root before building and restarting', async () => {
    vi.mocked(process.cwd).mockReturnValue('/repo/workspaces/feature-pan-2095/subdir');
    mocks.statSync
      .mockReturnValueOnce({ mtimeMs: 1000 })
      .mockReturnValueOnce({ mtimeMs: 2000 });
    mockExecByCommand({
      "git 'rev-parse' '--show-toplevel'": [{ stdout: '/repo/workspaces/feature-pan-2095\n' }],
      "git 'fetch' 'origin' 'main'": [{ stdout: '' }],
      "git 'status' '--porcelain'": [{ stdout: '' }],
      "git 'rev-parse' 'HEAD'": [{ stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n` }],
      "git 'rev-parse' 'origin/main'": [{ stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n` }],
      "git 'worktree' 'prune'": [{ stdout: '' }],
      [`git 'worktree' 'add' '--detach' '${DEFAULT_BUILD_WORKTREE}' '${DEFAULT_ORIGIN_MAIN_SHA}'`]: [{ stdout: '' }],
      [`git 'worktree' 'remove' '--force' '${DEFAULT_BUILD_WORKTREE}'`]: [{ stdout: '' }],
    });
    mockSpawnExits();

    await reloadCommand({});

    expect(mocks.exec).toHaveBeenCalledWith(
      "git 'rev-parse' '--show-toplevel'",
      expect.objectContaining({ cwd: '/repo/workspaces/feature-pan-2095/subdir' }),
    );
    expect(mocks.exec).toHaveBeenCalledWith("git 'fetch' 'origin' 'main'", expect.objectContaining({ cwd: '/repo' }));
    expect(mocks.spawn).toHaveBeenCalledWith('/usr/bin/bun', ['install'], expect.objectContaining({ cwd: DEFAULT_BUILD_WORKTREE }));
    expect(mocks.restartDashboard).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      expect.objectContaining({ expectedIdentity: { repoRoot: '/repo', mode: 'primary' } }),
    );
  });

  describe('restart-approval gate (PAN-3729)', () => {
    it('builds first, then waits for approval before restarting', async () => {
      vi.stubEnv('OVERDECK_COMPOSER_RELOAD_ACTIVITY', 'reload-42');
      vi.stubEnv('OVERDECK_COMPOSER_RELOAD_LOG', '/tmp/reload-42.log');
      mocks.statSync
        .mockReturnValueOnce({ mtimeMs: 1000 })
        .mockReturnValueOnce({ mtimeMs: 2000 });
      mockSpawnExits();

      await reloadCommand({});

      expect(mocks.waitForRestartApproval).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'reload',
        requesterId: 'reload:1234',
      }), expect.anything());
      expect(mocks.reportComposerReloadProgress.mock.calls.map(([phase]) => phase))
        .toEqual(['building', 'awaiting-approval', 'restarting', 'completed']);
      expect(mocks.reportComposerReloadProgress).toHaveBeenLastCalledWith('completed', 'reload-42', '/tmp/reload-42.log');
      expect(process.env.OVERDECK_COMPOSER_RELOAD_ACTIVITY).toBeUndefined();
      expect(process.env.OVERDECK_COMPOSER_RELOAD_LOG).toBeUndefined();
      vi.unstubAllEnvs();
      // The build is ungated; only the restart waits.
      expect(mocks.spawn.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.waitForRestartApproval.mock.invocationCallOrder[0]);
      expect(mocks.waitForRestartApproval.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.restartDashboard.mock.invocationCallOrder[0]);
    });

    it('preserves the post-merge deploy identity when the script delegates to reload', async () => {
      process.env.OVERDECK_RESTART_INITIATOR = 'merge-step0';
      process.env.OVERDECK_ISSUE_ID = 'PAN-3329';
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mockSpawnExits();

      await reloadCommand({});

      expect(mocks.waitForRestartApproval).toHaveBeenCalledWith({
        requesterId: 'deploy:1234',
        kind: 'deploy',
        reason: 'post-merge deploy for PAN-3329',
        builtSha: DEFAULT_ORIGIN_MAIN_SHA,
      }, expect.objectContaining({ shouldYield: expect.any(Function) }));
    });

    it('keeps the freshly built deployment but restarts nothing when another approved restart already ran', async () => {
      mocks.statSync
        .mockReturnValueOnce({ mtimeMs: 1000 })
        .mockReturnValueOnce({ mtimeMs: 2000 });
      mockSpawnExits();
      mocks.waitForRestartApproval.mockResolvedValue({
        proceed: false,
        reason: 'satisfied',
        detail: 'another approved requester already restarted the dashboard',
      });

      await reloadCommand({});

      expect(mocks.restartDashboard).not.toHaveBeenCalled();
      expect(mocks.writeActiveDashboardBundle).toHaveBeenCalledWith(expect.objectContaining({ repoRoot: '/repo' }));
      expect(process.exitCode).toBeUndefined();
      const messages = vi.mocked(console.log).mock.calls.map(([message]) => String(message));
      expect(messages.some(message => message.includes('restarted nothing'))).toBe(true);
    });
  });

  describe('step aside for a newer reload (PAN-4888)', () => {
    const previousBundle = {
      repoRoot: DEFAULT_REPO_ROOT,
      deployRoot: DEFAULT_BUILD_WORKTREE,
      serverPath: `${DEFAULT_BUILD_WORKTREE}/dist/dashboard/server.js`,
    };
    const detail = 'superseded by a newer pan reload (PID 9) that builds origin/main 222222222222';

    beforeEach(() => {
      mocks.readActiveDashboardBundle.mockReturnValue(previousBundle);
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mocks.exec.mockImplementation(async (command: string) => {
        if (command === "git 'rev-parse' '--show-toplevel'") return { stdout: `${DEFAULT_REPO_ROOT}\n`, stderr: '' };
        if (command === "git 'rev-parse' 'HEAD'" || command === "git 'rev-parse' 'origin/main'") {
          return { stdout: `${DEFAULT_ORIGIN_MAIN_SHA}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      });
      mockSpawnExits();
      mocks.waitForRestartApproval.mockResolvedValue({ proceed: false, reason: 'superseded', detail });
    });

    it('passes a shouldYield hook to the gate wait', async () => {
      await reloadCommand({});

      const options = mocks.waitForRestartApproval.mock.calls[0]?.[1] as { shouldYield?: () => Promise<string | null> };
      expect(options.shouldYield).toEqual(expect.any(Function));
      await options.shouldYield?.();
      expect(mocks.reloadSupersedeDetail).toHaveBeenCalled();
    });

    it('steps aside before approval and restores the previous build', async () => {
      vi.stubEnv('OVERDECK_COMPOSER_RELOAD_ACTIVITY', 'reload-7');

      await reloadCommand({});
      vi.unstubAllEnvs();

      expect(mocks.writeActiveDashboardBundle).toHaveBeenLastCalledWith(previousBundle);
      expect(mocks.fsRename).toHaveBeenCalledWith(`/repo/dist.rollback.${process.pid}`, '/repo/dist');
      expect(mocks.exec).toHaveBeenCalledWith(
        `git 'worktree' 'remove' '--force' '${ALTERNATE_BUILD_WORKTREE}'`,
        expect.objectContaining({ cwd: DEFAULT_REPO_ROOT }),
      );
      expect(mocks.restartDashboard).not.toHaveBeenCalled();
      expect(mocks.writeRestartStatus).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      expect(mocks.reportComposerReloadProgress).toHaveBeenLastCalledWith('superseded', 'reload-7', undefined);
    });

    it('keeps the build when the running dashboard already runs it', async () => {
      mocks.readRunningBuildCommit.mockResolvedValue(DEFAULT_ORIGIN_MAIN_SHA);

      await reloadCommand({});

      expect(mocks.readRunningBuildCommit).toHaveBeenCalledWith(3011);
      expect(mocks.fsRename).not.toHaveBeenCalledWith(`/repo/dist.rollback.${process.pid}`, '/repo/dist');
      expect(mocks.exec).not.toHaveBeenCalledWith(
        `git 'worktree' 'remove' '--force' '${ALTERNATE_BUILD_WORKTREE}'`,
        expect.anything(),
      );
      expect(mocks.writeActiveDashboardBundle).not.toHaveBeenCalledWith(previousBundle);
      expect(mocks.restartDashboard).not.toHaveBeenCalled();
      expect(mocks.writeRestartStatus).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      expect(mocks.reportComposerReloadProgress.mock.calls.at(-1)?.[0]).toBe('superseded');
    });
  });

  describe('the supervisor follows the deployment (PAN-5729)', () => {
    function logged(): string {
      return [
        ...vi.mocked(console.log).mock.calls,
        ...vi.mocked(console.error).mock.calls,
      ].map((args) => args.map(String).join(' ')).join('\n');
    }

    it('repoints the stable link and restarts the supervisor after the dashboard is healthy', async () => {
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mockSpawnExits();

      await reloadCommand({});

      expect(mocks.pointCurrentDeployment).toHaveBeenCalledWith(DEFAULT_BUILD_WORKTREE);
      expect(mocks.redeploySupervisor).toHaveBeenCalledWith(DEFAULT_ORIGIN_MAIN_SHA);
      expect(mocks.restartDashboard.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.pointCurrentDeployment.mock.invocationCallOrder[0]);
      expect(mocks.pointCurrentDeployment.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.redeploySupervisor.mock.invocationCallOrder[0]);
      expect(logged()).toContain(`✓ Supervisor restarted on build ${DEFAULT_ORIGIN_MAIN_SHA.slice(0, 12)} (systemd)`);
      expect(process.exitCode).toBeUndefined();
    });

    it('fails the reload, without rolling the dashboard back, when the supervisor restart fails', async () => {
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mockSpawnExits();
      mocks.redeploySupervisor.mockResolvedValue({ kind: 'failed', manager: 'systemd', error: 'the supervisor did not answer' });

      await reloadCommand({});

      expect(mocks.restartDashboard).toHaveBeenCalledTimes(1);
      expect(mocks.fsRename).not.toHaveBeenCalledWith(`/repo/dist.rollback.${process.pid}`, '/repo/dist');
      expect(mocks.writeActiveDashboardBundle).not.toHaveBeenCalledWith(null);
      expect(mocks.writeRestartStatus).toHaveBeenLastCalledWith(expect.objectContaining({
        success: false,
        error: expect.stringContaining('supervisor restart failed (systemd)'),
      }));
      expect(process.exitCode).toBe(1);
    });

    it('does not restart the supervisor when the stable link could not be repointed', async () => {
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mockSpawnExits();
      mocks.pointCurrentDeployment.mockRejectedValue(new Error('EACCES'));

      await reloadCommand({});

      expect(mocks.redeploySupervisor).not.toHaveBeenCalled();
      expect(logged()).toContain('supervisor deployment link repoint failed');
      expect(process.exitCode).toBe(1);
    });

    it('treats a supervisor that is not running as nothing to do', async () => {
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mockSpawnExits();
      mocks.redeploySupervisor.mockResolvedValue({ kind: 'not-running' });

      await reloadCommand({});

      expect(logged()).toContain('Supervisor not running');
      expect(process.exitCode).toBeUndefined();
    });

    it('moves the link but leaves the supervisor alone when the new dashboard is alive but unverified', async () => {
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mocks.restartDashboard.mockRejectedValue(Object.assign(new Error('health timed out'), {
        failure: { stage: 'dashboard', reason: 'health timed out; dashboard left running', recovery: 'dashboard-left-running' },
      }));
      mockSpawnExits();

      await reloadCommand({});

      expect(mocks.pointCurrentDeployment).toHaveBeenCalledWith(DEFAULT_BUILD_WORKTREE);
      expect(mocks.redeploySupervisor).not.toHaveBeenCalled();
    });

    it('never moves the link to a build that was rolled back', async () => {
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mocks.restartDashboard.mockRejectedValue(Object.assign(new Error('health timed out'), {
        failure: { stage: 'dashboard', reason: 'the newly spawned dashboard exited before it became healthy' },
      }));
      mockSpawnExits();

      await reloadCommand({});

      expect(mocks.pointCurrentDeployment).not.toHaveBeenCalled();
      expect(mocks.redeploySupervisor).not.toHaveBeenCalled();
    });

    it('never moves the link when the build fails', async () => {
      mockSpawnExits({ build: 1 });

      await reloadCommand({});

      expect(mocks.pointCurrentDeployment).not.toHaveBeenCalled();
      expect(mocks.redeploySupervisor).not.toHaveBeenCalled();
    });

    it('restarts nothing on --skip-build, which deploys no new generation', async () => {
      await reloadCommand({ skipBuild: true });

      expect(mocks.pointCurrentDeployment).not.toHaveBeenCalled();
      expect(mocks.redeploySupervisor).not.toHaveBeenCalled();
    });

    it('follows the build when another approved restart already put it live', async () => {
      mocks.statSync.mockReturnValue({ mtimeMs: 2000 });
      mockSpawnExits();
      mocks.waitForRestartApproval.mockResolvedValue({
        proceed: false,
        reason: 'satisfied',
        detail: 'another approved requester already restarted the dashboard',
      });

      await reloadCommand({});

      expect(mocks.pointCurrentDeployment).toHaveBeenCalledWith(DEFAULT_BUILD_WORKTREE);
      expect(mocks.redeploySupervisor).toHaveBeenCalledWith(DEFAULT_ORIGIN_MAIN_SHA);
    });
  });
});
