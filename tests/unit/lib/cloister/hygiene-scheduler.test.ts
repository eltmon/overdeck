import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  patrolDockerBridgePool: vi.fn(async () => [] as string[]),
  reconcileIdleWorkspaceStacks: vi.fn(async () => [] as string[]),
  reapMergedStrikeWorkspaces: vi.fn(async () => [] as string[]),
  reapOrphanedDashboardServers: vi.fn(async () => [] as string[]),
  reapLeftoverPlaywrightBrowsers: vi.fn(async () => [] as string[]),
  reapHerdrResiduePanes: vi.fn(async () => [] as string[]),
  endLeftoverTmuxServers: vi.fn(async () => [] as string[]),
  removeFinishedFolders: vi.fn(async () => [] as string[]),
  sweepTranscriptRetention: vi.fn(async () => [] as string[]),
  sweepAgentTmpDirs: vi.fn(async () => [] as string[]),
  reconcileMergedIssueDocker: vi.fn(async () => [] as string[]),
  sweepOrphanedSwarmSlots: vi.fn(async () => [] as string[]),
  patrolDiskPressure: vi.fn(async () => [] as string[]),
  patrolMemoryPressure: vi.fn(async () => [] as string[]),
  refreshHostHeartbeatForEphemeralVms: vi.fn(async () => [] as string[]),
  refreshClaudeCredentialsForActiveRemoteAgents: vi.fn(async () => [] as string[]),
  heartbeatFlyMachines: vi.fn(async () => [] as string[]),
  sweepFlyMachines: vi.fn(async () => [] as string[]),
  observeThenSweepFlyMachines: vi.fn(async () => [] as string[]),
  syncFlyCodexAuth: vi.fn(async () => [] as string[]),
  sweepSpriteMachines: vi.fn(async () => [] as string[]),
  loadCloisterConfigSync: vi.fn(() => ({ retention: { transcript_days: 30 } })),
}));

vi.mock('../../../../src/lib/cloister/bridge-pool-patrol.js', () => ({
  patrolDockerBridgePool: mocks.patrolDockerBridgePool,
}));
vi.mock('../../../../src/lib/cloister/idle-stack-reaper.js', () => ({
  reconcileIdleWorkspaceStacks: mocks.reconcileIdleWorkspaceStacks,
}));
vi.mock('../../../../src/lib/cloister/strike-workspace-reaper.js', () => ({
  reapMergedStrikeWorkspaces: mocks.reapMergedStrikeWorkspaces,
}));
vi.mock('../../../../src/lib/cloister/orphan-dashboard-server-reaper.js', () => ({
  reapOrphanedDashboardServers: mocks.reapOrphanedDashboardServers,
}));
vi.mock('../../../../src/lib/cloister/playwright-mcp-reaper.js', () => ({
  reapLeftoverPlaywrightBrowsers: mocks.reapLeftoverPlaywrightBrowsers,
}));
vi.mock('../../../../src/lib/cloister/herdr-residue-reaper.js', () => ({
  reapHerdrResiduePanes: mocks.reapHerdrResiduePanes,
}));
vi.mock('../../../../src/lib/cloister/leftover-tmux-servers.js', () => ({
  endLeftoverTmuxServers: mocks.endLeftoverTmuxServers,
}));
vi.mock('../../../../src/lib/cloister/finished-folder-removal.js', () => ({
  removeFinishedFolders: mocks.removeFinishedFolders,
}));
vi.mock('../../../../src/lib/cloister/transcript-retention.js', () => ({
  sweepTranscriptRetention: mocks.sweepTranscriptRetention,
}));
vi.mock('../../../../src/lib/cloister/agent-tmp-sweep.js', () => ({
  sweepAgentTmpDirs: mocks.sweepAgentTmpDirs,
}));
vi.mock('../../../../src/lib/cloister/merged-docker-reconcile.js', () => ({
  reconcileMergedIssueDocker: mocks.reconcileMergedIssueDocker,
}));
vi.mock('../../../../src/lib/cloister/swarm-orphan-sweep.js', () => ({
  sweepOrphanedSwarmSlots: mocks.sweepOrphanedSwarmSlots,
}));
vi.mock('../../../../src/lib/cloister/disk-pressure-patrol.js', () => ({
  patrolDiskPressure: mocks.patrolDiskPressure,
}));
vi.mock('../../../../src/lib/cloister/memory-pressure-patrol.js', () => ({
  patrolMemoryPressure: mocks.patrolMemoryPressure,
}));
vi.mock('../../../../src/lib/remote/remote-agents.js', () => ({
  refreshHostHeartbeatForEphemeralVms: mocks.refreshHostHeartbeatForEphemeralVms,
}));
vi.mock('../../../../src/lib/remote/remote-credential-refresh.js', () => ({
  refreshClaudeCredentialsForActiveRemoteAgents: mocks.refreshClaudeCredentialsForActiveRemoteAgents,
}));
vi.mock('../../../../src/lib/remote/fly-machine-loops.js', () => ({
  heartbeatFlyMachines: mocks.heartbeatFlyMachines,
  sweepFlyMachines: mocks.sweepFlyMachines,
  syncFlyCodexAuth: mocks.syncFlyCodexAuth,
}));
// PAN-5841: the sweep runs inside observeThenSweepFlyMachines, after the compute observer.
vi.mock('../../../../src/lib/remote/fly-compute-observer.js', () => ({
  observeThenSweepFlyMachines: mocks.observeThenSweepFlyMachines,
}));
// PAN-5838: the Sprite sweep, every 60 s.
vi.mock('../../../../src/lib/remote/sprite-machine-loops.js', () => ({
  sweepSpriteMachines: mocks.sweepSpriteMachines,
}));
vi.mock('../../../../src/lib/cloister/config.js', () => ({
  loadCloisterConfigSync: mocks.loadCloisterConfigSync,
}));

const {
  startHygieneScheduler,
  stopHygieneScheduler,
  isHygieneSchedulerRunning,
} = await import('../../../../src/lib/cloister/hygiene-scheduler.js');

describe('hygiene-scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    stopHygieneScheduler();
    vi.useRealTimers();
  });

  it('is not running until started, and running once started', () => {
    expect(isHygieneSchedulerRunning()).toBe(false);
    startHygieneScheduler();
    expect(isHygieneSchedulerRunning()).toBe(true);
  });

  it('runs every routine once immediately on start', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.patrolDockerBridgePool).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileIdleWorkspaceStacks).toHaveBeenCalledTimes(1);
    expect(mocks.reapMergedStrikeWorkspaces).toHaveBeenCalledTimes(1);
    expect(mocks.reapOrphanedDashboardServers).toHaveBeenCalledTimes(1);
    expect(mocks.reapLeftoverPlaywrightBrowsers).toHaveBeenCalledTimes(1);
    expect(mocks.reapHerdrResiduePanes).toHaveBeenCalledTimes(1);
    expect(mocks.sweepTranscriptRetention).toHaveBeenCalledTimes(1);
    expect(mocks.sweepAgentTmpDirs).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileMergedIssueDocker).toHaveBeenCalledTimes(1);
    expect(mocks.sweepOrphanedSwarmSlots).toHaveBeenCalledTimes(1);
    expect(mocks.patrolDiskPressure).toHaveBeenCalledTimes(1);
    expect(mocks.patrolMemoryPressure).toHaveBeenCalledTimes(1);
    expect(mocks.refreshHostHeartbeatForEphemeralVms).toHaveBeenCalledTimes(1);
    expect(mocks.refreshClaudeCredentialsForActiveRemoteAgents).toHaveBeenCalledTimes(1);
    expect(mocks.heartbeatFlyMachines).toHaveBeenCalledTimes(1);
    expect(mocks.observeThenSweepFlyMachines).toHaveBeenCalledTimes(1);
    expect(mocks.syncFlyCodexAuth).toHaveBeenCalledTimes(1);
    expect(mocks.sweepSpriteMachines).toHaveBeenCalledTimes(1);
  });

  it('fires the 60s-cadence routines on their own interval', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();

    await vi.advanceTimersByTimeAsync(60_000);

    expect(mocks.patrolDockerBridgePool).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileIdleWorkspaceStacks).toHaveBeenCalledTimes(1);
    expect(mocks.reapMergedStrikeWorkspaces).toHaveBeenCalledTimes(1);
    // PAN-3917 FR-11: both carried over from deacon.ts's 60s patrol — the
    // merged-issue Docker half of the closed-issue reaper, and the swarm
    // orphan-slot GC that swarmJanitorPass ran on every cycle.
    expect(mocks.reconcileMergedIssueDocker).toHaveBeenCalledTimes(1);
    expect(mocks.sweepOrphanedSwarmSlots).toHaveBeenCalledTimes(1);
    // PAN-4295: the remote heartbeat and credential refresh, each with no argument
    // reaching its deps parameter.
    expect(mocks.refreshHostHeartbeatForEphemeralVms).toHaveBeenCalledTimes(1);
    expect(mocks.refreshHostHeartbeatForEphemeralVms).toHaveBeenCalledWith();
    expect(mocks.refreshClaudeCredentialsForActiveRemoteAgents).toHaveBeenCalledTimes(1);
    expect(mocks.refreshClaudeCredentialsForActiveRemoteAgents).toHaveBeenCalledWith();
    // PAN-4652: the Fly machine heartbeat and sweep, also every 60 s. PAN-5841: the
    // sweep runs after the compute observer, in one entry.
    expect(mocks.heartbeatFlyMachines).toHaveBeenCalledTimes(1);
    expect(mocks.heartbeatFlyMachines).toHaveBeenCalledWith();
    expect(mocks.observeThenSweepFlyMachines).toHaveBeenCalledTimes(1);
    expect(mocks.observeThenSweepFlyMachines).toHaveBeenCalledWith();
    // PAN-4296: the Codex sign-in sync, every 60 s with no argument.
    expect(mocks.syncFlyCodexAuth).toHaveBeenCalledTimes(1);
    expect(mocks.syncFlyCodexAuth).toHaveBeenCalledWith();
    // PAN-5838: the Sprite sweep, every 60 s with no argument.
    expect(mocks.sweepSpriteMachines).toHaveBeenCalledTimes(1);
    expect(mocks.sweepSpriteMachines).toHaveBeenCalledWith();
    // ~10-minute-cadence routines must not have fired yet.
    expect(mocks.reapOrphanedDashboardServers).not.toHaveBeenCalled();
    expect(mocks.reapLeftoverPlaywrightBrowsers).not.toHaveBeenCalled();
    expect(mocks.reapHerdrResiduePanes).not.toHaveBeenCalled();
  });

  it('fires the 15s-cadence resource-pressure routines on their own interval', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    mocks.patrolDiskPressure.mockClear();
    mocks.patrolMemoryPressure.mockClear();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(mocks.patrolDiskPressure).toHaveBeenCalledTimes(1);
    expect(mocks.patrolMemoryPressure).toHaveBeenCalledTimes(1);
  });

  it('fires the ~10-minute-cadence reapers (dashboard servers, playwright) after 10 minutes', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    mocks.reapOrphanedDashboardServers.mockClear();
    mocks.reapLeftoverPlaywrightBrowsers.mockClear();
    mocks.reapHerdrResiduePanes.mockClear();
    mocks.endLeftoverTmuxServers.mockClear();

    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(mocks.reapOrphanedDashboardServers).toHaveBeenCalledTimes(1);
    expect(mocks.reapLeftoverPlaywrightBrowsers).toHaveBeenCalledTimes(1);
    expect(mocks.reapHerdrResiduePanes).toHaveBeenCalledTimes(1);
    expect(mocks.endLeftoverTmuxServers).toHaveBeenCalledTimes(1);
  });

  it('fires the hourly transcript retention sweep after an hour', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    mocks.sweepTranscriptRetention.mockClear();

    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(mocks.sweepTranscriptRetention).toHaveBeenCalledTimes(1);
    expect(mocks.sweepTranscriptRetention).toHaveBeenCalledWith({ transcriptDays: 30 });
  });

  it('looks for finished folders at the start and every hour (PAN-7991)', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    expect(mocks.removeFinishedFolders).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.removeFinishedFolders).toHaveBeenCalledTimes(2);
  });

  it('fires the hourly agent tmp sweep after an hour', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    mocks.sweepAgentTmpDirs.mockClear();

    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(mocks.sweepAgentTmpDirs).toHaveBeenCalledTimes(1);
    expect(mocks.sweepAgentTmpDirs).toHaveBeenCalledWith();
  });

  it('stop() clears every interval — no further firings', async () => {
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();

    stopHygieneScheduler();
    expect(isHygieneSchedulerRunning()).toBe(false);

    await vi.advanceTimersByTimeAsync(60 * 60_000);

    for (const mock of Object.values(mocks)) {
      if ('mock' in mock) expect(mock).not.toHaveBeenCalled();
    }
  });

  it('skips a Codex sign-in sync tick while the previous pass is still running (PAN-4296)', async () => {
    let finish!: () => void;
    mocks.syncFlyCodexAuth.mockImplementationOnce(() => new Promise<string[]>((resolve) => { finish = () => resolve([]); }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.syncFlyCodexAuth).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.syncFlyCodexAuth).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[hygiene-scheduler] syncFlyCodexAuth: skipped: the previous pass is still running');

    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.syncFlyCodexAuth).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it('PAN-6441: skips overlapping ticks for any slow hygiene routine via singleFlight', async () => {
    let finish!: () => void;
    mocks.reconcileIdleWorkspaceStacks.mockImplementationOnce(() => new Promise<string[]>((resolve) => { finish = () => resolve([]); }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.reconcileIdleWorkspaceStacks).toHaveBeenCalledTimes(1);

    // Two 60 s ticks while the first pass is still running: neither starts a second pass.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.reconcileIdleWorkspaceStacks).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[hygiene-scheduler] reconcileIdleWorkspaceStacks: skipped: the previous pass is still running');
    // Other routines keep their own cadence.
    expect(mocks.patrolDockerBridgePool.mock.calls.length).toBeGreaterThan(1);

    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.reconcileIdleWorkspaceStacks).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it('starting twice does not double-schedule', async () => {
    startHygieneScheduler();
    startHygieneScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.patrolDockerBridgePool).toHaveBeenCalledTimes(1);
  });
});
