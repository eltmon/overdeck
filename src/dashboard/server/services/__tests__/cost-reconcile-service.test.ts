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
  getBackendPanes: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock('../dashboard-db-task.js', () => ({ runDashboardDbJob: mocks.runDashboardDbJob }));
vi.mock('../../../../lib/costs/reconciler.js', () => ({
  recordCollectedCostEvents: mocks.recordCollectedCostEvents,
  recordOverdeckCostEvents: mocks.recordOverdeckCostEvents,
}));
vi.mock('../backend-inventory.js', () => ({ getBackendPanes: mocks.getBackendPanes }));

import type { BackendPane } from '@overdeck/contracts';
import { lookupFileReconcileState } from '../../../../lib/costs/skip-cache.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import {
  FULL_SWEEP_INTERVAL_MS,
  RECENT_AGENT_GRACE_MS,
  startCostReconcileService,
  stopCostReconcileService,
} from '../cost-reconcile-service.js';

const RECONCILE_INTERVAL_MS = 5 * 60_000;

function agentPane(agentId: string): BackendPane {
  return { id: agentId, agentId, harness: 'claude-code', model: 'claude-opus-5', state: 'working' };
}

const BATCH = 250;
const NOTHING_TO_CORRECT = { filesRead: 0, remaining: 0, corrected: 0, advisorCalls: 0, missingRequests: 0, addedUsd: 0, errors: [] };
const NOTHING_TO_MAKE_UP = { done: true, remaining: 0, waiting: 0, sessions: 0, requests: 0, addedUsd: 0, errors: [] };
const NOTHING_COUNTED_TWICE = { done: true, remaining: 0, sessions: 0, entries: 0, removedUsd: 0, errors: [] };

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

/** The pi, codex and ohmypi sweeps; the two Claude steps have their own tests below. */
const collectorSweeps = () => mocks.runDashboardDbJob.mock.calls
  .filter(([op, payload]) => op === 'costReconcileSweep' && !(payload as { source: string }).source.startsWith('claude-'));

describe('cost reconcile service (PAN-6109)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-cost-reconcile-service-'));
    process.env.OVERDECK_HOME = home;
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.runDashboardDbJob.mockImplementation(async (op: string, payload: { source: string }, onProgress: (p: unknown) => Promise<void>) => {
      if (op === 'reclassifyUnknownCostEvents') return { updated: 0 };
      if (payload.source === 'claude-correction') return NOTHING_TO_CORRECT;
      if (payload.source === 'claude-makeup') return NOTHING_TO_MAKE_UP;
      if (payload.source === 'claude-double-count') return NOTHING_COUNTED_TWICE;
      if (payload.source === 'pi') {
        await onProgress({
          events: Array.from({ length: BATCH }, (_, i) => piEvent(i)),
          verdicts: [{ path: '/fixture/pi.jsonl', mtimeMs: 1, size: 2, verdict: 'imported', inode: 11, byteOffset: 2 }],
        });
        return { events: [], verdicts: [], stats: { scanned: 1, cacheSkipped: 0, sessionsWithData: 1 }, errors: [] };
      }
      if (payload.source === 'ohmypi') {
        await onProgress({
          events: [{ ...codexEvent(0), agentId: 'conv-a', sessionType: 'ohmypi', requestId: 'ohmypi:s:m0', costBasis: 'reported' }],
          verdicts: [{ path: '/fixture/conv.jsonl', mtimeMs: 5, size: 6, verdict: 'imported' }],
        });
        return { stats: { scanned: 1, cacheSkipped: 0 } };
      }
      await onProgress({
        events: Array.from({ length: BATCH }, (_, i) => codexEvent(i)),
        verdicts: [{ path: '/fixture/rollout.jsonl', mtimeMs: 3, size: 4, verdict: 'imported' }],
      });
      return { stats: { scanned: 1, cacheSkipped: 0 } };
    });
    mocks.getBackendPanes.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    stopCostReconcileService();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.runDashboardDbJob.mockReset();
    mocks.recordCollectedCostEvents.mockClear();
    mocks.recordOverdeckCostEvents.mockClear();
    mocks.getBackendPanes.mockReset();
    closeOverdeckDatabase();
    delete process.env.OVERDECK_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('writes each batch with one call and persists the skip verdicts', async () => {
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.recordCollectedCostEvents).toHaveBeenCalledTimes(1);
    expect(mocks.recordCollectedCostEvents.mock.calls[0]![0]).toHaveLength(BATCH);

    expect(mocks.recordOverdeckCostEvents).toHaveBeenCalledTimes(2);
    expect(mocks.recordOverdeckCostEvents.mock.calls[1]![0]).toMatchObject([{ ts: expect.any(Date), agentId: 'conv-a', costBasis: 'reported' }]);
    expect(lookupFileReconcileState('/fixture/conv.jsonl')).toMatchObject({ mtimeMs: 5, size: 6, verdict: 'imported' });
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
      if (payload.source === 'claude-correction') return NOTHING_TO_CORRECT;
      if (payload.source === 'claude-makeup') return NOTHING_TO_MAKE_UP;
      if (payload.source === 'claude-double-count') return NOTHING_COUNTED_TWICE;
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

  it('passes maxVerdicts 100 in every sweep payload', async () => {
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);

    const sweepCalls = collectorSweeps();
    expect(sweepCalls).toHaveLength(3);
    for (const [, payload] of sweepCalls) {
      expect(payload).toMatchObject({ maxEvents: 250, maxVerdicts: 100 });
    }
  });

  describe('interval scoping (PAN-6484)', () => {
    it('the startup sweep is unscoped', async () => {
      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0);

      const sweepCalls = collectorSweeps();
      expect(sweepCalls).toHaveLength(3);
      for (const [, payload] of sweepCalls) {
        expect(payload).not.toHaveProperty('agentIds');
      }
    });

    it('an interval sweep scopes to agents seen live in the last 30 minutes', async () => {
      mocks.getBackendPanes.mockResolvedValue([agentPane('agent-pan-1')]);
      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0);
      mocks.getBackendPanes.mockResolvedValue([agentPane('agent-pan-2')]);
      mocks.runDashboardDbJob.mockClear();

      await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);

      const sweepCalls = collectorSweeps();
      expect(sweepCalls).toHaveLength(3);
      for (const [, payload] of sweepCalls) {
        expect(payload).toMatchObject({ agentIds: ['agent-pan-1', 'agent-pan-2'] });
      }
    });

    it('an agent leaves the scope 30 minutes after it was last seen', async () => {
      mocks.getBackendPanes.mockResolvedValue([agentPane('agent-pan-1'), agentPane('agent-pan-always')]);
      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0);
      mocks.getBackendPanes.mockResolvedValue([agentPane('agent-pan-always')]);
      mocks.runDashboardDbJob.mockClear();

      // Exactly 30 minutes since agent-pan-1 was last seen: the grace window (> 30 min) has not yet elapsed.
      await vi.advanceTimersByTimeAsync(RECENT_AGENT_GRACE_MS);
      const atThirty = collectorSweeps();
      expect(atThirty.at(-1)?.[1]).toMatchObject({ agentIds: ['agent-pan-1', 'agent-pan-always'] });

      mocks.runDashboardDbJob.mockClear();
      await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS); // 35 minutes: agent-pan-1's grace window has elapsed.
      const atThirtyFive = collectorSweeps();
      const payload = atThirtyFive.at(-1)?.[1] as { agentIds?: string[] };
      expect(payload?.agentIds).toEqual(['agent-pan-always']);
    });

    it('an idle interval tick skips the collectors but still runs the UNKNOWN backfill', async () => {
      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0);
      mocks.runDashboardDbJob.mockClear();

      await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);

      const sweepCalls = collectorSweeps();
      expect(sweepCalls).toHaveLength(0);
      expect(mocks.runDashboardDbJob).toHaveBeenCalledWith('reclassifyUnknownCostEvents');
    });

    it('a full sweep runs again 60 minutes after the last successful one', async () => {
      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0);
      mocks.runDashboardDbJob.mockClear();

      // No agent ever appears, so every intermediate tick is idle; only the 60-minute full-sweep tick dispatches.
      await vi.advanceTimersByTimeAsync(FULL_SWEEP_INTERVAL_MS);

      const sweepCalls = collectorSweeps();
      expect(sweepCalls).toHaveLength(3);
      for (const [, payload] of sweepCalls) {
        expect(payload).not.toHaveProperty('agentIds');
      }
    });

    it('reads the sessions of a live conversation when no native agent runs (PAN-8267)', async () => {
      mocks.getBackendPanes.mockResolvedValue([agentPane('conv-a')]);
      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0);
      mocks.runDashboardDbJob.mockClear();

      await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);

      expect(collectorSweeps().map(([, payload]) => payload)).toContainEqual({ source: 'ohmypi', maxEvents: 250, maxVerdicts: 100, agentIds: ['conv-a'] });
    });

    it('a failed ohmypi sweep leaves the Claude steps running and keeps the next tick unscoped (PAN-8267)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mocks.getBackendPanes.mockResolvedValue([agentPane('conv-a')]);
      const answer = mocks.runDashboardDbJob.getMockImplementation()!;
      mocks.runDashboardDbJob.mockImplementation(async (op: string, payload: { source: string }, onProgress: (p: unknown) => Promise<void>) => {
        if (payload?.source === 'ohmypi') throw new Error('ohmypi sweep boom');
        return answer(op, payload, onProgress);
      });

      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledWith('[cost-reconciler] ohmypi sweep failed:', 'ohmypi sweep boom');
      expect(mocks.runDashboardDbJob.mock.calls.slice(-3).map(([, payload]) => (payload as { source: string }).source))
        .toEqual(['claude-correction', 'claude-makeup', 'claude-double-count']);
      mocks.runDashboardDbJob.mockClear();

      await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
      expect(collectorSweeps()).toHaveLength(3);
      for (const [, payload] of collectorSweeps()) expect(payload).not.toHaveProperty('agentIds');
    });

    it('a failed codex sweep keeps the next tick unscoped', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mocks.runDashboardDbJob.mockReset();
      mocks.runDashboardDbJob.mockImplementation(async (
        op: string, payload: { source: string }, onProgress?: (p: unknown) => Promise<void>,
      ) => {
        if (op === 'reclassifyUnknownCostEvents') return { updated: 0 };
      if (payload.source === 'claude-correction') return NOTHING_TO_CORRECT;
      if (payload.source === 'claude-makeup') return NOTHING_TO_MAKE_UP;
      if (payload.source === 'claude-double-count') return NOTHING_COUNTED_TWICE;
        if (payload.source === 'pi') {
          await onProgress?.({ events: [], verdicts: [] });
          return { events: [], verdicts: [], stats: { scanned: 0, cacheSkipped: 0, sessionsWithData: 0 }, errors: [] };
        }
        throw new Error('codex sweep boom');
      });

      startCostReconcileService();
      await vi.advanceTimersByTimeAsync(0); // startup: codex rejects, so lastFullSweepAtMs is never stamped.
      mocks.runDashboardDbJob.mockClear();

      await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);

      const sweepCalls = collectorSweeps();
      expect(sweepCalls).toHaveLength(3);
      for (const [, payload] of sweepCalls) {
        expect(payload).not.toHaveProperty('agentIds');
      }
    });
  });
});

describe('the two Claude steps (PAN-7459, PAN-7830)', () => {
  let home: string;
  let corrections: number;
  let makeups: number;
  let doubles: number;
  let answer: () => Promise<unknown>;
  let makeupAnswer: () => Promise<unknown>;
  let doublesAnswer: () => Promise<unknown>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-7459-reconcile-service-'));
    process.env.OVERDECK_HOME = home;
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    corrections = 0;
    answer = async () => NOTHING_TO_CORRECT;
    makeups = 0;
    makeupAnswer = async () => NOTHING_TO_MAKE_UP;
    doubles = 0;
    doublesAnswer = async () => NOTHING_COUNTED_TWICE;
    mocks.getBackendPanes.mockReset().mockResolvedValue([]);
    mocks.runDashboardDbJob.mockReset().mockImplementation(async (op: string, payload?: { source: string }) => {
      if (op === 'reclassifyUnknownCostEvents') return { updated: 0 };
      if (payload!.source === 'claude-correction') {
        corrections += 1;
        return answer();
      }
      if (payload!.source === 'claude-makeup') {
        makeups += 1;
        return makeupAnswer();
      }
      if (payload!.source === 'claude-double-count') {
        doubles += 1;
        return doublesAnswer();
      }
      return { events: [], verdicts: [], stats: { scanned: 0, cacheSkipped: 0, sessionsWithData: 0 }, errors: [] };
    });
  });

  afterEach(() => {
    stopCostReconcileService();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.runDashboardDbJob.mockReset();
    closeOverdeckDatabase();
    delete process.env.OVERDECK_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('corrects after the other sweeps, goes on every tick while transcripts remain, then only with a full sweep', async () => {
    answer = async () => ({ ...NOTHING_TO_CORRECT, filesRead: 5, remaining: 3 });
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.runDashboardDbJob.mock.calls.slice(-3)).toEqual([
      ['costReconcileSweep', { source: 'claude-correction', maxMs: 30_000 }],
      ['costReconcileSweep', { source: 'claude-makeup', maxMs: 30_000 }],
      ['costReconcileSweep', { source: 'claude-double-count', maxMs: 30_000 }],
    ]);
    expect(corrections).toBe(1);

    answer = async () => ({ ...NOTHING_TO_CORRECT, filesRead: 3 });
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(corrections).toBe(2);
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(corrections).toBe(2);
    await vi.advanceTimersByTimeAsync(FULL_SWEEP_INTERVAL_MS - 2 * RECONCILE_INTERVAL_MS);
    expect(corrections).toBe(3);
  });

  it('logs a failure and leaves the other sweeps of the tick finished', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    answer = async () => { throw new Error('disk full'); };
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('[cost-reconciler] Claude cost correction failed:', 'disk full');
    const sources = mocks.runDashboardDbJob.mock.calls.map(([, payload]) => (payload as { source: string } | undefined)?.source);
    expect(sources).toEqual(['pi', undefined, 'codex', 'ohmypi', 'claude-correction', 'claude-makeup', 'claude-double-count']);
    // The tick counts as a full sweep, so the next one is scoped and corrects nothing.
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(corrections).toBe(1);
  });

  it('adds missing costs in every tick while sessions are left, then with a full sweep until it is done', async () => {
    makeupAnswer = async () => ({ ...NOTHING_TO_MAKE_UP, done: false, remaining: 2, sessions: 3 });
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(makeups).toBe(2);
    expect(corrections).toBe(1);

    makeupAnswer = async () => ({ ...NOTHING_TO_MAKE_UP, done: false, waiting: 1 });
    await vi.advanceTimersByTimeAsync(2 * RECONCILE_INTERVAL_MS);
    expect(makeups).toBe(3);

    makeupAnswer = async () => NOTHING_TO_MAKE_UP;
    await vi.advanceTimersByTimeAsync(FULL_SWEEP_INTERVAL_MS);
    expect(makeups).toBe(4);
    await vi.advanceTimersByTimeAsync(2 * FULL_SWEEP_INTERVAL_MS);
    expect(makeups).toBe(4);
  });

  it('logs when adding fails, leaves the rest of the tick finished, and tries again with the next full sweep', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    makeupAnswer = async () => { throw new Error('disk full'); };
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('[cost-reconciler] Adding the missing Claude costs failed:', 'disk full');
    expect(corrections).toBe(1);
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(makeups).toBe(1);
    await vi.advanceTimersByTimeAsync(FULL_SWEEP_INTERVAL_MS);
    expect(makeups).toBe(2);
  });

  it('takes out what was counted twice in every tick while sessions are left, and never again once it is done', async () => {
    doublesAnswer = async () => ({ ...NOTHING_COUNTED_TWICE, done: false, remaining: 2, sessions: 3 });
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(doubles).toBe(2);
    doublesAnswer = async () => NOTHING_COUNTED_TWICE;
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(doubles).toBe(3);
    await vi.advanceTimersByTimeAsync(2 * FULL_SWEEP_INTERVAL_MS);
    expect(doubles).toBe(3);
  });

  it('logs when taking out fails, after the other steps, and tries again with the next full sweep', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    doublesAnswer = async () => { throw new Error('disk full'); };
    startCostReconcileService();
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('[cost-reconciler] Taking out costs that were counted twice failed:', 'disk full');
    expect([corrections, makeups]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(doubles).toBe(1);
    await vi.advanceTimersByTimeAsync(FULL_SWEEP_INTERVAL_MS);
    expect(doubles).toBe(2);
  });
});
