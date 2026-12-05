/** PAN-6057 WI-23: the Flywheel start route returns near-limit lines and starts anyway. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlanUsageSnapshot } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({
  startFlywheel: vi.fn(),
  snapshot: null as PlanUsageSnapshot | null,
  routedModels: vi.fn(async () => ['claude-opus-5-5', 'claude-sonnet-5-5']),
}));

vi.mock('../../../../lib/flywheel/actions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/flywheel/actions.js')>()),
  startFlywheel: mocks.startFlywheel,
}));
vi.mock('../../services/plan-usage-service.js', () => ({ getPlanUsageSnapshot: () => mocks.snapshot }));
vi.mock('../../../../lib/plan-usage/headroom.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/plan-usage/headroom.js')>()),
  routedModels: mocks.routedModels,
}));

const { postFlywheelStartPayload } = await import('../flywheel.js');

function claudeAt(usedPercent: number): PlanUsageSnapshot {
  return {
    generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true,
    providers: [{
      id: 'claude', name: 'Claude', plan: 'Max', planLong: null, manageUsageUrl: null, activeAccountKey: 'claude:native',
      accounts: [{
        key: 'claude:native', provider: 'claude', label: 'x', email: null, isNative: true, plan: 'Max', status: 'ok', error: null,
        stale: false, source: 'oauth', checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
        windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent, resetsAt: '2026-12-08T19:00:00.000Z', windowMinutes: 10080, modelScope: null, limitReached: false }],
      }],
    }],
  };
}

describe('postFlywheelStartPayload headroom (PAN-6057)', () => {
  beforeEach(() => {
    mocks.startFlywheel.mockReset().mockResolvedValue({ session: 'conv-flywheel' });
  });

  it('starts the flywheel and returns the near-limit line (preflight-flywheel.ac1)', async () => {
    mocks.snapshot = claudeAt(84);
    const result = await postFlywheelStartPayload({});
    expect(result.status).toBe(200);
    expect(mocks.startFlywheel).toHaveBeenCalledTimes(1);
    const lines = (result.body as { headroomWarnings: string[] }).headroomWarnings;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Headroom: Claude weekly limit at 84%/);
  });

  it('returns an empty list without a snapshot (preflight-flywheel.ac2)', async () => {
    mocks.snapshot = null;
    const result = await postFlywheelStartPayload({});
    expect(result).toEqual({ status: 200, body: { session: 'conv-flywheel', headroomWarnings: [] } });
  });

  it('returns no lines when the start fails', async () => {
    mocks.snapshot = claudeAt(84);
    mocks.startFlywheel.mockRejectedValue(new Error('boom'));
    const result = await postFlywheelStartPayload({});
    expect((result.body as Record<string, unknown>)['headroomWarnings']).toBeUndefined();
  });
});
