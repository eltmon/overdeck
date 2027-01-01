/**
 * PAN-6748: a planned issue whose workspace stack has no containers is
 * rebuilt before its work agent spawns. When Docker's bridge network pool is
 * full that rebuild fails creating the stack's network. The refusal then
 * carries the daemon's reason as the Error's `cause` (the spawn route's 422
 * used to say only "No Docker containers found"), and the failure spends no
 * rebuild attempt and starts no cooldown, so the first retry after a network
 * frees rebuilds instead of finding the three attempts spent.
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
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
  mocks.rebuildWorkspaceStack.mockReset();
  mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: true }));
});

describe('assertWorkspaceStackHealthyForSpawn on a stack with no containers (PAN-6748)', () => {
  it('rebuilds the missing stack and lets the work spawn proceed in one call', async () => {
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67481', 'work')).resolves.toBeUndefined();
    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(1);
  });

  it('a pool-exhausted rebuild carries the daemon refusal and the fix, not only the health reasons', async () => {
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: false, error: COMPOSE_FAILURE }));

    const err = await refusal('PAN-67482');

    const detail = stackSpawnRefusalDetail(err);
    expect(detail).toContain(
      'Automatic rebuild failed: failed to create network overdeck-feature-pan-1_devnet: '
      + 'Error response from daemon: all predefined address pools have been fully subnetted',
    );
    expect(detail).toContain('Docker has no free network, and no stopped workspace could give one back. Stop a workspace that you do not need.');
    expect(detail).not.toMatch(/daemon\.json|default-address-pools|docker compose/);
    expect((err as Error).message).toContain('all predefined address pools have been fully subnetted');
  });

  it('keeps the full pool as the reason when the eviction failed too (PAN-8174)', async () => {
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({
      success: false,
      error: `${COMPOSE_FAILURE}\nNo stopped workspace stack could be brought down to free a network (down-failed: Resource is still in use).`,
    }));
    expect(stackSpawnRefusalDetail(await refusal('PAN-67489'))).toContain('all predefined address pools have been fully subnetted');
  });

  it('a pool-exhausted rebuild spends no attempt and no cooldown, so the call after a network frees rebuilds', async () => {
    mocks.rebuildWorkspaceStack
      .mockReturnValueOnce(Effect.succeed({ success: false, error: COMPOSE_FAILURE }))
      .mockReturnValueOnce(Effect.succeed({ success: false, error: COMPOSE_FAILURE }))
      .mockReturnValueOnce(Effect.succeed({ success: false, error: COMPOSE_FAILURE }))
      .mockReturnValueOnce(Effect.succeed({ success: false, error: COMPOSE_FAILURE }))
      .mockReturnValue(Effect.succeed({ success: true }));

    for (let i = 0; i < 4; i += 1) {
      expect(stackSpawnRefusalDetail(await refusal('PAN-67483'))).toContain('fully subnetted');
    }
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67483', 'work')).resolves.toBeUndefined();
    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(5);
  });

  it('a rebuild that already brought a stack down keeps its attempt and starts the cooldown (PAN-6752)', async () => {
    const spent = `${COMPOSE_FAILURE}\nBrought down the stopped stack of MIN-1209, but Docker still refused the network.`;
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: false, error: spent }));

    const first = stackSpawnRefusalDetail(await refusal('PAN-67485'));
    expect(first).toContain('Brought down the stopped stack of MIN-1209');
    expect(first).not.toContain('found no stopped workspace stack');
    await refusal('PAN-67485');

    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(1);
  });

  it('a pool-exhausted rebuild still lets a ship spawn fall back to the host', async () => {
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: false, error: COMPOSE_FAILURE }));

    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67484', 'ship')).resolves.toBeUndefined();
  });

  it('any other failed rebuild starts the cooldown, and a refusal on it repeats the last failure', async () => {
    mocks.rebuildWorkspaceStack.mockReturnValue(Effect.succeed({
      success: false,
      error: 'Command failed: docker compose up -d --build\nfailed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
    }));

    await refusal('PAN-67486');
    const err = await refusal('PAN-67486');

    expect(mocks.rebuildWorkspaceStack).toHaveBeenCalledTimes(1);
    expect(stackSpawnRefusalDetail(err)).toBe(
      'The last automatic rebuild failed with: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
    );
  });
});
