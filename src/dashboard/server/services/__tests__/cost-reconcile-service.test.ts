/**
 * The dashboard cost sweep writes one batched call per collected batch
 * (PAN-6109), never one commit per event, and still persists skip verdicts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runDashboardDbJob: vi.fn(),
  recordCollectedCostEvents: vi.fn(async (events: unknown[]) => ({
    inserted: events.length, duplicates: 0, earliestEventTs: null, latestEventTs: null,
  })),
  recordOverdeckCostEvents: vi.fn(async (events: unknown[]) => ({
    inserted: events.length, duplicates: 0, earliestEventTs: null, latestEventTs: null,
  })),
  recordSkipVerdict: vi.fn(),
}));

vi.mock('../dashboard-db-task.js', () => ({ runDashboardDbJob: mocks.runDashboardDbJob }));
vi.mock('../../../../lib/costs/reconciler.js', () => ({
  recordCollectedCostEvents: mocks.recordCollectedCostEvents,
  recordOverdeckCostEvents: mocks.recordOverdeckCostEvents,
}));
vi.mock('../../../../lib/costs/skip-cache.js', () => ({ recordSkipVerdict: mocks.recordSkipVerdict }));

import { startCostReconcileService, stopCostReconcileService } from '../cost-reconcile-service.js';

const BATCH = 250;

function piEvent(i: number) {
  return {
    event: { ts: '2026-12-05T17:00:00.000Z', requestId: `pi-${i}`, input: 1, output: 1, cost: 0 },
    sourceFile: 'reconciler:/fixture/pi.jsonl',
  };
}

function codexEvent(i: number) {
  return {
    ts: '2026-12-05T17:00:00.000Z', issueId: 'PAN-6109', agentId: 'agent-pan-6109', sessionId: 's',
    sessionType: 'codex', provider: 'openai', model: 'gpt-5.5', input: 1, output: 1, cacheRead: 0,
    cacheWrite: 0, cost: 0, requestId: `codex-${i}`, sourceFile: '/fixture/rollout.jsonl',
  };
}

describe('cost reconcile service (PAN-6109)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.runDashboardDbJob.mockImplementation(async (op: string, payload: { source: string }, onProgress: (p: unknown) => Promise<void>) => {
      if (op === 'reclassifyUnknownCostEvents') return { updated: 0 };
      if (payload.source === 'pi') {
        await onProgress({
          events: Array.from({ length: BATCH }, (_, i) => piEvent(i)),
          verdicts: [{ path: '/fixture/pi.jsonl', mtimeMs: 1, size: 2, verdict: 'imported' }],
        });
        return { events: [], verdicts: [], stats: { scanned: 1, cacheSkipped: 0, sessionsWithData: 1 }, errors: [] };
      }
      await onProgress({
        events: Array.from({ length: BATCH }, (_, i) => codexEvent(i)),
        verdicts: [{ path: '/fixture/rollout.jsonl', mtimeMs: 3, size: 4, verdict: 'imported' }],
      });
      return { stats: { scanned: 1, cacheSkipped: 0 } };
    });
  });

  afterEach(() => {
    stopCostReconcileService();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.runDashboardDbJob.mockReset();
    mocks.recordCollectedCostEvents.mockClear();
    mocks.recordOverdeckCostEvents.mockClear();
    mocks.recordSkipVerdict.mockClear();
  });

  it('writes each pi and codex batch with one call and persists the skip verdicts', async () => {
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.recordCollectedCostEvents).toHaveBeenCalledTimes(1);
    expect(mocks.recordCollectedCostEvents.mock.calls[0]![0]).toHaveLength(BATCH);

    expect(mocks.recordOverdeckCostEvents).toHaveBeenCalledTimes(1);
    const codexEvents = mocks.recordOverdeckCostEvents.mock.calls[0]![0] as Array<{ ts: unknown }>;
    expect(codexEvents).toHaveLength(BATCH);
    expect(codexEvents.every((event) => event.ts instanceof Date)).toBe(true);

    expect(mocks.recordSkipVerdict).toHaveBeenCalledWith('/fixture/pi.jsonl', 1, 2, 'imported');
    expect(mocks.recordSkipVerdict).toHaveBeenCalledWith('/fixture/rollout.jsonl', 3, 4, 'imported');
    // PAN-6436: the UNKNOWN backfill runs through the DB worker job surface, not on the main thread.
    expect(mocks.runDashboardDbJob).toHaveBeenCalledWith('reclassifyUnknownCostEvents');
  });
});
