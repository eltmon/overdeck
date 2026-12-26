/**
 * PAN-6066: a 36-45 minute closed-issue reaper pass must not hold up the
 * other patrol routines. Modeled on deacon-lite-boot-deferred-handoff.test.ts
 * (same mocks, same seeded planning state + deferred hand-off), but drives a
 * reaper pass that outlasts many patrol ticks under fake timers.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listWorkspaces: vi.fn(),
  liveAgentInventory: vi.fn(),
  readAutoSpawnConsentForRetry: vi.fn(),
  spawnWorkAgentThroughAgentsEndpoint: vi.fn(),
  isDeaconGloballyPaused: vi.fn(),
  reconcileClosedIssueAgents: vi.fn(),
  checkApiErrorAgents: vi.fn(),
  emitActivityEntry: vi.fn(),
  listAgentStates: vi.fn(),
  notifyPipeline: vi.fn(),
  reapFinishedRemoteAgents: vi.fn(),
  releaseHeldCodeRabbitFeedback: vi.fn(async () => [] as string[]),
  recoverAdvisoryFollowups: vi.fn(),
}));

vi.mock('../../workspaces/resolver.js', () => ({ listWorkspaces: mocks.listWorkspaces }));
vi.mock('../../terminal-backends/inventory.js', () => ({ liveAgentInventory: mocks.liveAgentInventory }));
vi.mock('../../planning/auto-spawn-consent.js', () => ({ readAutoSpawnConsentForRetry: mocks.readAutoSpawnConsentForRetry }));
vi.mock('../work-agent-start.js', () => ({ spawnWorkAgentThroughAgentsEndpoint: mocks.spawnWorkAgentThroughAgentsEndpoint }));
vi.mock('../../overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: mocks.isDeaconGloballyPaused }));
vi.mock('../closed-issue-reaper.js', () => ({ reconcileClosedIssueAgents: mocks.reconcileClosedIssueAgents }));
vi.mock('../deacon-api-recovery.js', () => ({ checkApiErrorAgents: mocks.checkApiErrorAgents }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: mocks.emitActivityEntry }));
vi.mock('../../agents.js', () => ({ listAgentStates: mocks.listAgentStates }));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));
vi.mock('../flywheel-watchdog.js', () => ({ watchFlywheelLoop: async () => [] }));
// PAN-7409: this routine asks the dashboard over HTTP, which the faked clock does not wait for; its own tests cover it.
vi.mock('../flywheel-startable-watch.js', () => ({ watchStartableOrderItems: async () => [] }));
// PAN-4547: the automatic close-out pass reads GitHub; its own tests cover it.
vi.mock('../auto-close-out-patrol.js', () => ({ runAutoCloseOutPass: async () => {} }));
// PAN-6066: this test drives several patrol ticks to completion (unlike the
// boot-deferred-handoff model, which only needs the first tick to progress
// far enough to spawn). The real reapFinishedRemoteAgents dynamically imports
// the Fly remote-agent module graph and can hang with no Fly setup present,
// which would otherwise wedge every tick behind patrolInFlight forever.
vi.mock('../remote-reap-routine.js', () => ({ reapFinishedRemoteAgents: mocks.reapFinishedRemoteAgents }));
vi.mock('../coderabbit-held-release.js', () => ({ releaseHeldCodeRabbitFeedback: mocks.releaseHeldCodeRabbitFeedback }));
vi.mock('../advisory-followup-patrol.js', () => ({ recoverAdvisoryFollowups: mocks.recoverAdvisoryFollowups }));

const { recordHandoffDeferred } = await import('../deferred-handoff.js');
const { readPipelineJournal } = await import('../pipeline-journal.js');
const {
  startDeaconLite,
  stopDeaconLite,
  DEACON_LITE_INTERVAL_MS,
  __resetClosedIssueReapForTests,
} = await import('../deacon-lite.js');

const T0 = Date.parse('2026-09-24T10:00:00.000Z');
const MINUTE = 60_000;
const ISSUE = 'PAN-6066';

let overdeckHome: string;
let workspace: string;

function seedPlanningState(startedAt: number): void {
  const planningDir = join(overdeckHome, 'agents', 'planning-pan-6066');
  mkdirSync(planningDir, { recursive: true });
  writeFileSync(join(planningDir, 'state.json'), JSON.stringify({
    id: 'planning-pan-6066',
    issueId: ISSUE,
    workspace,
    role: 'plan',
    model: 'test-model',
    status: 'running',
    startedAt: new Date(startedAt).toISOString(),
  }), 'utf-8');
}

function handoffEntries() {
  return readPipelineJournal(workspace).filter((entry) => entry.type.startsWith('handoff.'));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  overdeckHome = mkdtempSync(join(tmpdir(), 'pan-6066-slow-reaper-home-'));
  process.env.OVERDECK_HOME = overdeckHome;
  workspace = mkdtempSync(join(tmpdir(), 'pan-6066-slow-reaper-ws-'));

  mocks.listWorkspaces.mockReturnValue([{ id: 'ws1', issueId: ISSUE, path: workspace }]);
  mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [] });
  mocks.readAutoSpawnConsentForRetry.mockResolvedValue('granted');
  mocks.spawnWorkAgentThroughAgentsEndpoint.mockResolvedValue({ spawned: true, agentId: 'agent-pan-6066' });
  mocks.isDeaconGloballyPaused.mockReturnValue(false);
  mocks.reconcileClosedIssueAgents.mockResolvedValue([]);
  mocks.checkApiErrorAgents.mockResolvedValue([]);
  mocks.listAgentStates.mockReturnValue([]);
  mocks.reapFinishedRemoteAgents.mockResolvedValue([]);
  mocks.releaseHeldCodeRabbitFeedback.mockResolvedValue([]);
  mocks.recoverAdvisoryFollowups.mockResolvedValue([]);

  seedPlanningState(T0 - 5 * MINUTE);
  recordHandoffDeferred({
    workspacePath: workspace,
    issueId: ISSUE,
    error: 'Work agent count is at the configured ceiling (14/10).',
    httpStatus: 409,
    now: T0,
  });
});

afterEach(() => {
  stopDeaconLite();
  __resetClosedIssueReapForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(overdeckHome, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
  vi.clearAllMocks();
});

describe('deacon-lite: closed-issue reaper does not starve the patrol (PAN-6066)', () => {
  it('retries a deferred hand-off on time while a 45-minute reaper pass runs', async () => {
    mocks.reconcileClosedIssueAgents.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([]), 45 * MINUTE)),
    );

    startDeaconLite();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);

    expect(mocks.spawnWorkAgentThroughAgentsEndpoint).toHaveBeenCalledTimes(1);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started', source: 'deacon-lite' });
    // Single flight across the four ticks (t=0, 1min, 2min, 3min).
    expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(1);
  });

  it('starts the next reaper pass only after the slow one finishes', async () => {
    mocks.reconcileClosedIssueAgents.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([]), 45 * MINUTE)),
    );

    startDeaconLite();
    await vi.advanceTimersByTimeAsync(47 * MINUTE);

    expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(2);
  });

  it('starts no reaper pass while the Deacon is frozen, and one once it is thawed', async () => {
    mocks.isDeaconGloballyPaused.mockReturnValue(true);

    startDeaconLite();
    await vi.advanceTimersByTimeAsync(3 * DEACON_LITE_INTERVAL_MS);

    expect(mocks.reconcileClosedIssueAgents).not.toHaveBeenCalled();

    // Without this, a patrol that never gets to the reaper would pass too.
    mocks.isDeaconGloballyPaused.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(DEACON_LITE_INTERVAL_MS);

    expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(1);
  });
});
