/**
 * PAN-5623 WI-6: the spawn gate starts a stack a memory reclaim stopped before
 * it reads stack health, and reads health from the fresh listing the restore
 * returns. Review and plan spawns never touch the stack.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  restoreReclaimedStackForSpawn: vi.fn(),
  ensureUiContainersRunning: vi.fn(),
  getWorkspaceStackHealth: vi.fn(),
  listDockerContainersSince: vi.fn(),
  resolveIssueStackDiskHold: vi.fn(),
  rebuildWorkspaceStack: vi.fn(),
  emitActivityEntry: vi.fn(),
  emitFinalFailure: vi.fn(),
}));

vi.mock('../../workspace/stack-restore.js', () => ({
  restoreReclaimedStackForSpawn: mocks.restoreReclaimedStackForSpawn,
  ensureUiContainersRunning: mocks.ensureUiContainersRunning,
}));

vi.mock('../../workspace/stack-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/stack-health.js')>()),
  getWorkspaceStackHealth: mocks.getWorkspaceStackHealth,
  listDockerContainersSince: mocks.listDockerContainersSince,
}));

vi.mock('../../workspace/disk-cost.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/disk-cost.js')>()),
  resolveIssueStackDiskHold: mocks.resolveIssueStackDiskHold,
}));

vi.mock('../../workspace/rebuild-stack.js', () => ({
  rebuildWorkspaceStack: mocks.rebuildWorkspaceStack,
}));

vi.mock('../../cloister/pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cloister/pr-facts.js')>()),
  getPrFacts: vi.fn(async () => ({ changesRequested: false })),
}));

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: mocks.emitActivityEntry,
  emitFinalFailure: mocks.emitFinalFailure,
}));

import { assertWorkspaceStackHealthyForSpawn } from '../spawn-prep.js';

const HEALTHY = { healthy: true, reasons: [], lastObserved: '2026-11-23T00:00:00.000Z' };
const UNHEALTHY = { healthy: false, reasons: ['myn-feature-min-1144-api-1 service exited (0)'], lastObserved: '2026-11-23T00:00:00.000Z' };
const FRESH = [{ id: 'id-api', name: 'myn-feature-min-1144-api-1', status: 'Up 1 second', state: 'running' }];

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'spawn-gate-restore-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.getWorkspaceStackHealth.mockReturnValue(Effect.succeed(HEALTHY));
  mocks.resolveIssueStackDiskHold.mockResolvedValue(null);
  mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: true }));
  mocks.ensureUiContainersRunning.mockResolvedValue({ kind: 'none' });
  mocks.emitFinalFailure.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

describe('spawn gate restores a reclaimed stack first (PAN-5623)', () => {
  it('passes the fresh listing from the restore to the health read', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(FRESH);

    await assertWorkspaceStackHealthyForSpawn('MIN-1144', 'work', false, workspace);

    expect(mocks.restoreReclaimedStackForSpawn).toHaveBeenCalledExactlyOnceWith('MIN-1144', workspace);
    expect(mocks.getWorkspaceStackHealth).toHaveBeenCalledWith('MIN-1144', { workspacePath: workspace, containers: FRESH });
    expect(mocks.restoreReclaimedStackForSpawn.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.getWorkspaceStackHealth.mock.invocationCallOrder[0]!);
  });

  it('reads health without a listing when the restore started nothing', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);

    await assertWorkspaceStackHealthyForSpawn('MIN-1145', 'test', false, workspace);

    expect(mocks.restoreReclaimedStackForSpawn).toHaveBeenCalledOnce();
    expect(mocks.getWorkspaceStackHealth).toHaveBeenCalledWith('MIN-1145', { workspacePath: workspace });
    expect(Object.keys(mocks.getWorkspaceStackHealth.mock.calls[0]![1] as object)).toEqual(['workspacePath']);
  });

  it.each([['review'], ['plan']] as const)('never restores for a %s spawn', async (role) => {
    await assertWorkspaceStackHealthyForSpawn('MIN-1146', role, false, workspace);
    expect(mocks.restoreReclaimedStackForSpawn).not.toHaveBeenCalled();
  });

  it('continues to the existing rebuild path when the restore could not start the stack', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);
    mocks.getWorkspaceStackHealth.mockReturnValue(Effect.succeed(UNHEALTHY));

    await assertWorkspaceStackHealthyForSpawn('MIN-1147', 'work', false, workspace);

    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledOnce();
  });
});

describe('spawn gate never rebuilds on an old container list (PAN-7059)', () => {
  it('reads a new list first, and leaves a stack that turns out to be running alone', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);
    mocks.getWorkspaceStackHealth
      .mockReturnValueOnce(Effect.succeed(UNHEALTHY))
      .mockReturnValue(Effect.succeed(HEALTHY));
    const before = Date.now();

    await assertWorkspaceStackHealthyForSpawn('MIN-1153', 'work', false, workspace);

    const { listedSince } = mocks.getWorkspaceStackHealth.mock.calls[1]![1] as { listedSince: number };
    expect(listedSince).toBeGreaterThanOrEqual(before);
    expect(mocks.rebuildWorkspaceStack).not.toHaveBeenCalled();
  });
});

describe('spawn gate starts the ui profile for test spawns (PAN-6449)', () => {
  it('ac1: calls restoreReclaimedStackForSpawn then ensureUiContainersRunning before the health read, for role test', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);
    mocks.ensureUiContainersRunning.mockResolvedValue({ kind: 'none' });

    await assertWorkspaceStackHealthyForSpawn('MIN-1148', 'test', false, workspace);

    expect(mocks.restoreReclaimedStackForSpawn).toHaveBeenCalledExactlyOnceWith('MIN-1148', workspace);
    expect(mocks.ensureUiContainersRunning).toHaveBeenCalledExactlyOnceWith({ issueId: 'MIN-1148', workspacePath: workspace });
    expect(mocks.restoreReclaimedStackForSpawn.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.ensureUiContainersRunning.mock.invocationCallOrder[0]!);
    expect(mocks.ensureUiContainersRunning.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.getWorkspaceStackHealth.mock.invocationCallOrder[0]!);
  });

  it('ac2: never calls ensureUiContainersRunning for role work, but still restores', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);

    await assertWorkspaceStackHealthyForSpawn('MIN-1149', 'work', false, workspace);

    expect(mocks.restoreReclaimedStackForSpawn).toHaveBeenCalledOnce();
    expect(mocks.ensureUiContainersRunning).not.toHaveBeenCalled();
  });

  it('ac3: a failed ui start still resolves for a healthy stack and emits exactly one warn entry', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);
    mocks.ensureUiContainersRunning.mockResolvedValue({ kind: 'failed', error: 'compose up failed' });

    await expect(assertWorkspaceStackHealthyForSpawn('MIN-1150', 'test', false, workspace)).resolves.toBeUndefined();

    const warnCalls = mocks.emitActivityEntry.mock.calls.filter(([entry]) => (entry as { level: string }).level === 'warn');
    expect(warnCalls).toHaveLength(1);
    expect((warnCalls[0]![0] as { message: string }).message).toMatch(/^workspace-ui-start-failed:/);
  });

  it('reads health from a listing that began after the ui containers started (PAN-7059)', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);
    mocks.ensureUiContainersRunning.mockResolvedValue({ kind: 'started', started: ['ui'] });
    mocks.listDockerContainersSince.mockResolvedValue({ containers: FRESH, beganAt: '2026-12-23T02:28:00.000Z' });
    const before = Date.now();

    await assertWorkspaceStackHealthyForSpawn('MIN-1152', 'test', false, workspace);

    expect(mocks.listDockerContainersSince).toHaveBeenCalledOnce();
    expect(mocks.listDockerContainersSince.mock.calls[0]![0]).toBeGreaterThanOrEqual(before);
    expect(mocks.getWorkspaceStackHealth).toHaveBeenCalledWith('MIN-1152', { workspacePath: workspace, containers: FRESH });
  });

  it('ac4: calls ensureUiContainersRunning again after a successful rebuild, before resolving', async () => {
    mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);
    mocks.getWorkspaceStackHealth
      .mockReturnValueOnce(Effect.succeed(UNHEALTHY))
      .mockReturnValueOnce(Effect.succeed(UNHEALTHY))
      .mockReturnValue(Effect.succeed(HEALTHY));
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: true }));

    await assertWorkspaceStackHealthyForSpawn('MIN-1151', 'test', false, workspace);

    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledOnce();
    expect(mocks.ensureUiContainersRunning).toHaveBeenCalledTimes(2);
    expect(mocks.rebuildWorkspaceStack.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.ensureUiContainersRunning.mock.invocationCallOrder[1]!);
  });
});

describe('spawn gate exhausted rebuilds (PAN-5950)', () => {
  it('tells the operator about --wipe-volumes once automatic rebuilds, which keep volumes, are exhausted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.parse('2026-12-03T00:00:00.000Z'));
      mocks.restoreReclaimedStackForSpawn.mockResolvedValue(undefined);
      mocks.getWorkspaceStackHealth.mockReturnValue(Effect.succeed(UNHEALTHY));
      mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: false, error: 'compose up failed' }));

      // Three rebuild attempts, each past the 15-minute cooldown, all fail.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(assertWorkspaceStackHealthyForSpawn('MIN-5950', 'work', false, workspace)).rejects.toThrow();
        vi.setSystemTime(Date.now() + 16 * 60_000);
      }

      await expect(assertWorkspaceStackHealthyForSpawn('MIN-5950', 'work', false, workspace))
        .rejects.toThrow(/Automatic rebuilds failed 3 times\. .*`pan workspace rebuild MIN-5950 --wipe-volumes` rebuilds it clean; that deletes the workspace's volumes/);
      expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
