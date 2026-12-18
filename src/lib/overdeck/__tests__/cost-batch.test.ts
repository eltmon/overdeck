/**
 * Paced, batched cost_events writes (PAN-6109): row cap, lock-hold budget under
 * fake timers, a busy_timeout = 0 writer committing during every pause, the
 * record() dedup rule, the duration estimate and the lazy elapsed clock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { openDatabase, type SqliteDatabase } from '../../database/driver.js';
import {
  createCostWritePacer,
  estimateCostWriteDurationMs,
  writeCostEventsPaced,
  type CostEventRowSource,
  type CostWriteProgress,
} from '../cost-batch.js';

function makeEvent(i: number, overrides: Partial<CostEventRowSource> = {}): CostEventRowSource {
  return {
    ts: new Date(Date.UTC(2026, 11, 5, 17, 0, 0) + i * 1000),
    issueId: 'PAN-6109',
    agentId: 'agent-pan-6109',
    sessionId: 'session-1',
    sessionType: 'implementation',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    input: 10,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.01,
    requestId: `req-${i}`,
    sourceFile: '/fixture/transcript.jsonl',
    ...overrides,
  };
}

function makeEvents(count: number): CostEventRowSource[] {
  return Array.from({ length: count }, (_, i) => makeEvent(i));
}

function countRows(raw: SqliteDatabase): number {
  return Number(raw.prepare('SELECT COUNT(*) AS n FROM cost_events').get<{ n: number }>()!.n);
}

/** A clock that advances 1 ms on every read. */
function tickingClock(): () => number {
  let t = 0;
  return () => {
    t += 1;
    return t;
  };
}

async function settleWithFakeTimers<T>(promise: Promise<T>, stepMs: number): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => { settled = true; });
  while (!settled) await vi.advanceTimersByTimeAsync(stepMs);
  return tracked;
}

describe('cost-batch (PAN-6109)', () => {
  let odb: OverdeckTestDb;
  let raw: SqliteDatabase;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
    raw = odb.raw();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    teardownOverdeckTestDb(odb);
  });

  it('caps each transaction at 1,000 rows: 2,500 events commit in 3 transactions', async () => {
    const pacer = createCostWritePacer({ now: () => 0, sleep: async () => {} });
    const afterCommit = vi.spyOn(pacer, 'afterCommit');

    const result = await writeCostEventsPaced(raw, makeEvents(2500), pacer);

    expect(afterCommit.mock.calls.map(([commit]) => commit.inserted)).toEqual([1000, 1000, 500]);
    expect(result.inserted).toHaveLength(2500);
    expect(result.inserted.every(Boolean)).toBe(true);
    expect(countRows(raw)).toBe(2500);
  });

  it('keeps lock-held time at most maxLockHoldMs + 1 tick between pauses (fake timers)', async () => {
    vi.useFakeTimers();
    const log: Array<{ heldMs: number } | 'pause'> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 150) log.push('pause');
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    const pacer = createCostWritePacer({ now: tickingClock(), maxLockHoldMs: 20, pauseMs: 150 });
    const originalAfterCommit = pacer.afterCommit.bind(pacer);
    vi.spyOn(pacer, 'afterCommit').mockImplementation((commit) => {
      log.push({ heldMs: commit.heldMs });
      return originalAfterCommit(commit);
    });

    await settleWithFakeTimers(writeCostEventsPaced(raw, makeEvents(500), pacer), 150);

    let heldSinceYield = 0;
    let pauses = 0;
    for (const entry of log) {
      if (entry === 'pause') {
        pauses += 1;
        heldSinceYield = 0;
        continue;
      }
      expect(entry.heldMs).toBeLessThanOrEqual(21);
      heldSinceYield += entry.heldMs;
      expect(heldSinceYield).toBeLessThanOrEqual(21);
    }
    expect(pauses).toBeGreaterThan(0);
    expect(countRows(raw)).toBe(500);
  });

  it('lets a busy_timeout = 0 writer commit during every pause', async () => {
    vi.useFakeTimers();
    const other = openDatabase(odb.dbPath);
    other.exec('PRAGMA busy_timeout = 0');
    const insertOther = other.prepare('INSERT INTO cost_events (ts, request_id) VALUES (?, ?)');
    let pauses = 0;
    const concurrentWrite = () => {
      other.exec('BEGIN IMMEDIATE');
      insertOther.run(Date.now(), `concurrent-${pauses}`);
      other.exec('COMMIT');
    };
    const pacer = createCostWritePacer({
      now: tickingClock(),
      maxLockHoldMs: 20,
      pauseMs: 150,
      sleep: (ms) => {
        pauses += 1;
        concurrentWrite();
        return new Promise<void>((resolve) => setTimeout(resolve, ms));
      },
    });

    try {
      await settleWithFakeTimers(writeCostEventsPaced(raw, makeEvents(500), pacer), 150);
    } finally {
      other.close();
    }

    expect(pauses).toBeGreaterThan(0);
    expect(countRows(raw)).toBe(500 + pauses);
  });

  it('applies the record() dedup rule: request_id, else source_file, never when both are null', async () => {
    const pacer = createCostWritePacer({ sleep: async () => {} });
    const events = makeEvents(10);

    expect((await writeCostEventsPaced(raw, events, pacer)).inserted).toEqual(Array(10).fill(true));
    expect((await writeCostEventsPaced(raw, events, pacer)).inserted).toEqual(Array(10).fill(false));

    const sameSourceNoRequest = makeEvent(100, { requestId: null, sourceFile: '/fixture/transcript.jsonl' });
    expect((await writeCostEventsPaced(raw, [sameSourceNoRequest], pacer)).inserted).toEqual([false]);

    const anonymous = makeEvent(200, { requestId: null, sourceFile: null });
    expect((await writeCostEventsPaced(raw, [anonymous], pacer)).inserted).toEqual([true]);
    expect((await writeCostEventsPaced(raw, [anonymous], pacer)).inserted).toEqual([true]);
    expect(countRows(raw)).toBe(12);
  });

  it('fills a NULL effort on a request-id duplicate and changes nothing else (PAN-6079)', async () => {
    const pacer = createCostWritePacer({ sleep: async () => {} });
    const readRow = () => raw.prepare("SELECT effort, cost, input FROM cost_events WHERE request_id = 'r1'")
      .get<{ effort: string | null; cost: number; input: number }>()!;

    await writeCostEventsPaced(raw, [makeEvent(1, { requestId: 'r1', effort: null, cost: 0.5, input: 7 })], pacer);
    expect(readRow()).toEqual({ effort: null, cost: 0.5, input: 7 });

    // A duplicate with no effort leaves NULL alone.
    await writeCostEventsPaced(raw, [makeEvent(1, { requestId: 'r1', effort: null })], pacer);
    expect(readRow().effort).toBeNull();

    const fill = await writeCostEventsPaced(raw, [makeEvent(1, { requestId: 'r1', effort: 'high', cost: 9, input: 99 })], pacer);
    expect(fill.inserted).toEqual([false]);
    expect(readRow()).toEqual({ effort: 'high', cost: 0.5, input: 7 });
    expect(countRows(raw)).toBe(1);

    // A recorded effort is never replaced.
    await writeCostEventsPaced(raw, [makeEvent(1, { requestId: 'r1', effort: 'low' })], pacer);
    expect(readRow().effort).toBe('high');
  });

  it('estimates write duration from 0.1 ms per event plus pauses', () => {
    expect(estimateCostWriteDurationMs(643000)).toBe(160750);
    expect(estimateCostWriteDurationMs(0)).toBe(0);
  });

  it('starts the elapsed clock at the first write, not at construction', async () => {
    let t = 0;
    const reports: CostWriteProgress[] = [];
    const pacer = createCostWritePacer({
      now: () => t,
      sleep: async () => {},
      progressEveryMs: 0,
      onProgress: (progress) => reports.push(progress),
    });
    t += 10_000;

    await writeCostEventsPaced(raw, makeEvents(10), pacer);
    pacer.finish();

    expect(reports.length).toBeGreaterThan(0);
    for (const report of reports) expect(report.elapsedMs).toBeLessThan(10_000);
    expect(reports.at(-1)).toMatchObject({ inserted: 10, duplicates: 0, transactions: 1 });
  });
});
