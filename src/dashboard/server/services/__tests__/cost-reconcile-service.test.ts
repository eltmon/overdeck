/**
 * The dashboard cost sweep writes one batched call per collected batch
 * (PAN-6109), never one commit per event, and still persists skip verdicts
 * and byte-offset cursors (PAN-6442) into a real temp overdeck.db.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runDashboardDbJob: vi.fn(),
  recordCollectedCostEvents: vi.fn(async (events: unknown[]) => ({
    inserted: events.length, duplicates: 0, earliestEventTs: null, latestEventTs: null,
  })),
  recordOverdeckCostEvents: vi.fn(async (events: unknown[]) => ({
    inserted: events.length, duplicates: 0, earliestEventTs: null, latestEventTs: null,
  })),
}));

vi.mock('../dashboard-db-task.js', () => ({ runDashboardDbJob: mocks.runDashboardDbJob }));
vi.mock('../../../../lib/costs/reconciler.js', () => ({
  recordCollectedCostEvents: mocks.recordCollectedCostEvents,
  recordOverdeckCostEvents: mocks.recordOverdeckCostEvents,
}));

import { lookupFileReconcileState } from '../../../../lib/costs/skip-cache.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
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
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-cost-reconcile-service-'));
    process.env.OVERDECK_HOME = home;
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.runDashboardDbJob.mockImplementation(async (op: string, payload: { source: string }, onProgress: (p: unknown) => Promise<void>) => {
      if (op === 'reclassifyUnknownCostEvents') return { updated: 0 };
      if (payload.source === 'pi') {
        await onProgress({
          events: Array.from({ length: BATCH }, (_, i) => piEvent(i)),
          verdicts: [{ path: '/fixture/pi.jsonl', mtimeMs: 1, size: 2, verdict: 'imported', inode: 11, byteOffset: 2 }],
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
    closeOverdeckDatabase();
    delete process.env.OVERDECK_HOME;
    rmSync(home, { recursive: true, force: true });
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

    expect(lookupFileReconcileState('/fixture/pi.jsonl')).toMatchObject({ mtimeMs: 1, size: 2, verdict: 'imported' });
    expect(lookupFileReconcileState('/fixture/rollout.jsonl')).toEqual({
      path: '/fixture/rollout.jsonl', mtimeMs: 3, size: 4, verdict: 'imported', inode: null, byteOffset: null, prefixHash: null,
    });
    // PAN-6436: the UNKNOWN backfill runs through the DB worker job surface, not on the main thread.
    expect(mocks.runDashboardDbJob).toHaveBeenCalledWith('reclassifyUnknownCostEvents');
  });

  it('persists inode and byte_offset from pi sweep batches', async () => {
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);

    expect(lookupFileReconcileState('/fixture/pi.jsonl')).toEqual({
      path: '/fixture/pi.jsonl', mtimeMs: 1, size: 2, verdict: 'imported', inode: 11, byteOffset: 2, prefixHash: null,
    });
  });

  it('a verdict-only batch writes no cost events and persists its verdicts', async () => {
    mocks.runDashboardDbJob.mockReset();
    mocks.runDashboardDbJob.mockImplementation(async (
      op: string, payload: { source: string }, onProgress?: (p: unknown) => Promise<void>,
    ) => {
      if (op === 'reclassifyUnknownCostEvents') return { updated: 0 };
      if (payload.source === 'pi') {
        await onProgress!({
          events: [],
          verdicts: [
            { path: '/fixture/a.jsonl', mtimeMs: 1, size: 2, verdict: 'no-usage' },
            { path: '/fixture/b.jsonl', mtimeMs: 3, size: 4, verdict: 'no-usage' },
          ],
        });
        return { events: [], verdicts: [], stats: { scanned: 2, cacheSkipped: 0, sessionsWithData: 0 }, errors: [] };
      }
      return { stats: { scanned: 0, cacheSkipped: 0 } };
    });

    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.recordCollectedCostEvents).not.toHaveBeenCalled();
    expect(lookupFileReconcileState('/fixture/a.jsonl')).toMatchObject({ verdict: 'no-usage' });
    expect(lookupFileReconcileState('/fixture/b.jsonl')).toMatchObject({ verdict: 'no-usage' });
  });

  it('passes maxVerdicts 100 in both sweep payloads', async () => {
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);

    const sweepCalls = mocks.runDashboardDbJob.mock.calls.filter(([op]) => op === 'costReconcileSweep');
    expect(sweepCalls).toHaveLength(2);
    for (const [, payload] of sweepCalls) {
      expect(payload).toMatchObject({ maxEvents: 250, maxVerdicts: 100 });
    }
  });
});
