/**
 * PAN-6748: a planned issue whose workspace stack has no containers is
 * rebuilt before its work agent spawns. When Docker's bridge network pool is
 * full that rebuild cannot create the stack's network, so the gate holds
 * instead (counting no rebuild attempt), and every refusal carries the real
 * cause as the Error's `cause` for the spawn route's 422. Before this, the
 * deferred hand-off journaled only "No Docker containers found".
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveBridgePoolHold: vi.fn(),
  rebuildWorkspaceStack: vi.fn(),
}));

vi.mock('../../workspace/stack-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/stack-health.js')>()),
  getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
    healthy: false,
    reasons: ['No Docker containers found for workspace stack pan-1'],
    lastObserved: '2026-12-19T00:26:04.000Z',
  })),
}));

vi.mock('../../workspace/stack-restore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/stack-restore.js')>()),
  restoreReclaimedStackForSpawn: vi.fn(async () => undefined),
}));

vi.mock('../../docker-bridge-pool.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../docker-bridge-pool.js')>()),
  resolveBridgePoolHold: mocks.resolveBridgePoolHold,
}));

vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

vi.mock('../../workspace/disk-cost.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/disk-cost.js')>()),
  resolveIssueStackDiskHold: vi.fn(async () => null),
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
  emitActivityEntry: vi.fn(),
}));

import { assertWorkspaceStackHealthyForSpawn, stackSpawnRefusalDetail } from '../spawn-prep.js';

const POOL_HOLD = "Docker's bridge network pool is full (31 of ~31 networks: overdeck-feature-* 19, other 12), "
  + 'so the workspace docker stack overdeck-feature-pan-1 cannot create its network.';

const COMPOSE_FAILURE = [
  'Command failed: docker compose -f /w/.devcontainer/docker-compose.devcontainer.yml -p overdeck-feature-pan-1 up -d --build',
  ' Image overdeck-feature-pan-1-dev Building ',
  ' Image overdeck-feature-pan-1-dev Built ',
  ' Network overdeck-feature-pan-1_devnet Creating ',
  'failed to create network overdeck-feature-pan-1_devnet: Error response from daemon: all predefined address pools have been fully subnetted',
].join('\n');

async function refusal(issueId: string): Promise<unknown> {
  return assertWorkspaceStackHealthyForSpawn(issueId, 'work').then(() => null, (err: unknown) => err);
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.resolveBridgePoolHold.mockReset();
  mocks.resolveBridgePoolHold.mockResolvedValue(null);
  mocks.rebuildWorkspaceStack.mockReset();
  mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: true }));
});

describe('assertWorkspaceStackHealthyForSpawn on a stack with no containers (PAN-6748)', () => {
  it('rebuilds the missing stack and lets the work spawn proceed in one call', async () => {
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67481', 'work')).resolves.toBeUndefined();
    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(1);
  });

  it('holds a work spawn on a full bridge pool without rebuilding, and names the pool as the cause', async () => {
    mocks.resolveBridgePoolHold.mockResolvedValue(POOL_HOLD);

    const err = await refusal('PAN-67482');

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(POOL_HOLD);
    expect(stackSpawnRefusalDetail(err)).toBe(POOL_HOLD);
    expect(mocks.rebuildWorkspaceStack).not.toHaveBeenCalled();
  });

  it('counts no rebuild attempt while held, so the first call after a network frees rebuilds at once', async () => {
    mocks.resolveBridgePoolHold
      .mockResolvedValueOnce(POOL_HOLD)
      .mockResolvedValueOnce(POOL_HOLD)
      .mockResolvedValueOnce(POOL_HOLD)
      .mockResolvedValueOnce(POOL_HOLD)
      .mockResolvedValue(null);

    for (let i = 0; i < 4; i += 1) {
      expect(stackSpawnRefusalDetail(await refusal('PAN-67483'))).toBe(POOL_HOLD);
    }
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67483', 'work')).resolves.toBeUndefined();
    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(1);
  });

  it('a held review-class spawn falls back to the host without rebuilding', async () => {
    mocks.resolveBridgePoolHold.mockResolvedValue(POOL_HOLD);

    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67484', 'test')).resolves.toBeUndefined();
    expect(mocks.rebuildWorkspaceStack).not.toHaveBeenCalled();
  });

  it('a failed rebuild carries the daemon refusal, not only the health reasons', async () => {
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: false, error: COMPOSE_FAILURE }));

    const err = await refusal('PAN-67485');

    expect(stackSpawnRefusalDetail(err)).toBe(
      'Automatic rebuild failed: failed to create network overdeck-feature-pan-1_devnet: '
      + 'Error response from daemon: all predefined address pools have been fully subnetted',
    );
    expect((err as Error).message).toContain('all predefined address pools have been fully subnetted');
  });

  it('a refusal on the rebuild cooldown repeats the last rebuild failure', async () => {
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: false, error: COMPOSE_FAILURE }));

    await refusal('PAN-67486');
    const err = await refusal('PAN-67486');

    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(1);
    expect(stackSpawnRefusalDetail(err)).toContain('The last automatic rebuild failed with: failed to create network');
  });
});
