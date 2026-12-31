import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/lib/overdeck/cost.js', () => ({
  collectCodexCostEvents: vi.fn(),
}));
vi.mock('../../../src/lib/costs/reconciler.js', () => ({
  collectPiCostEvents: vi.fn(),
}));
vi.mock('../../../src/lib/costs/ohmypi-collector.js', () => ({
  collectOhmypiCostEvents: vi.fn(),
}));

import { collectCodexCostEvents } from '../../../src/lib/overdeck/cost.js';
import { collectOhmypiCostEvents } from '../../../src/lib/costs/ohmypi-collector.js';
import { collectPiCostEvents } from '../../../src/lib/costs/reconciler.js';
import { runDashboardDbJob, workerLane } from '../../../src/dashboard/server/services/dashboard-db-task.js';

describe('cost reconcile worker job', () => {
  beforeEach(() => {
    vi.mocked(collectCodexCostEvents).mockReset().mockResolvedValue({
      events: [], verdicts: [], stats: { scanned: 3, cacheSkipped: 2 }, skipped: [], errors: [],
    });
    vi.mocked(collectPiCostEvents).mockReset().mockResolvedValue({
      events: [], verdicts: [], stats: { scanned: 2, cacheSkipped: 1, sessionsWithData: 0 }, errors: [],
    });
    vi.mocked(collectOhmypiCostEvents).mockReset().mockResolvedValue({
      events: [], verdicts: [], stats: { scanned: 5, cacheSkipped: 4 }, skipped: [], errors: [],
    });
  });

  it('routes costReconcileSweep to the long worker lane', () => {
    expect(workerLane('costReconcileSweep')).toBe('long');
  });

  it('dispatches the codex collector through the database job surface', async () => {
    const result = await runDashboardDbJob('costReconcileSweep', { source: 'codex' });

    expect(collectCodexCostEvents).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ stats: { scanned: 3, cacheSkipped: 2 } });
  });

  it('dispatches the pi collector for a pi sweep payload', async () => {
    const result = await runDashboardDbJob('costReconcileSweep', { source: 'pi' });

    expect(collectPiCostEvents).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ stats: { scanned: 2, cacheSkipped: 1 } });
  });

  it('forwards agentIds, maxEvents and maxVerdicts to the pi collector', async () => {
    await runDashboardDbJob('costReconcileSweep', { source: 'pi', maxEvents: 250, maxVerdicts: 100, agentIds: ['agent-pan-1'] });

    expect(collectPiCostEvents).toHaveBeenCalledOnce();
    const options = vi.mocked(collectPiCostEvents).mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({ maxEvents: 250, maxVerdicts: 100, agentIds: ['agent-pan-1'] });
    expect(options).not.toHaveProperty('source');
  });

  it('dispatches the ohmypi collector with its options', async () => {
    const result = await runDashboardDbJob('costReconcileSweep', { source: 'ohmypi', maxEvents: 250, maxVerdicts: 100, agentIds: ['conv-a'] });

    expect(result).toMatchObject({ stats: { scanned: 5, cacheSkipped: 4 } });
    expect(collectOhmypiCostEvents).toHaveBeenCalledOnce();
    const options = vi.mocked(collectOhmypiCostEvents).mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({ maxEvents: 250, maxVerdicts: 100, agentIds: ['conv-a'] });
    expect(options).not.toHaveProperty('source');
    expect(collectCodexCostEvents).not.toHaveBeenCalled();
    expect(collectPiCostEvents).not.toHaveBeenCalled();
  });

  it('forwards agentIds, maxEvents and maxVerdicts to the codex collector', async () => {
    await runDashboardDbJob('costReconcileSweep', { source: 'codex', maxEvents: 250, maxVerdicts: 100, agentIds: ['agent-pan-1'] });

    expect(collectCodexCostEvents).toHaveBeenCalledOnce();
    const options = vi.mocked(collectCodexCostEvents).mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({ maxEvents: 250, maxVerdicts: 100, agentIds: ['agent-pan-1'] });
    expect(options).not.toHaveProperty('source');
  });
});
