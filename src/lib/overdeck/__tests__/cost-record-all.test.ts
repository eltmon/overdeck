/**
 * CostWriter.recordAll (PAN-6109): one appendMany per 1,000-event chunk, paced
 * batch writes, the record() dedup rule, read-only dry runs whose shared pacer
 * counts a key once, and no cost.event_recorded rows.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Effect, Layer } from 'effect';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { CostArchive, EventBusLive } from '../infra.js';
import { CostWriter, CostWriterLive, type CostEvent } from '../cost.js';
import { createCostWritePacer, type CostWritePacer } from '../cost-batch.js';

const BASE_TS = Date.UTC(2026, 11, 5, 17, 0, 0);

function makeEvent(i: number, overrides: Partial<CostEvent> = {}): CostEvent {
  return {
    ts: new Date(BASE_TS + i * 1000),
    issueId: 'PAN-6109' as CostEvent['issueId'],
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

function makeEvents(count: number): CostEvent[] {
  return Array.from({ length: count }, (_, i) => makeEvent(i));
}

describe('CostWriter.recordAll (PAN-6109)', () => {
  let odb: OverdeckTestDb;
  let appendManyCalls: number[];
  let layer: Layer.Layer<CostWriter>;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
    appendManyCalls = [];
    const archiveLayer = Layer.succeed(
      CostArchive,
      CostArchive.of({
        append: () => Effect.sync(() => { appendManyCalls.push(1); }),
        appendMany: (events) => Effect.sync(() => { appendManyCalls.push(events.length); }),
      }),
    );
    layer = CostWriterLive.pipe(
      Layer.provide(Layer.mergeAll(EventBusLive.pipe(Layer.provide(odb.dbLayer)), archiveLayer, odb.dbLayer)),
    );
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  const recordAll = (events: ReadonlyArray<CostEvent>, opts?: { dryRun?: boolean; pacer?: CostWritePacer }) =>
    Effect.runPromise(CostWriter.use((writer) => writer.recordAll(events, opts)).pipe(Effect.provide(layer)));

  const count = (sql: string) => Number(odb.raw().prepare(sql).get<{ n: number }>()!.n);
  const costRows = () => count('SELECT COUNT(*) AS n FROM cost_events');
  const eventRows = () => count('SELECT COUNT(*) AS n FROM events');

  it('writes 1,200 new events with one appendMany per 1,000-event chunk', async () => {
    const result = await recordAll(makeEvents(1200), { pacer: createCostWritePacer({ sleep: async () => {} }) });

    expect(result).toEqual({
      inserted: 1200,
      duplicates: 0,
      earliestEventTs: new Date(BASE_TS).toISOString(),
      latestEventTs: new Date(BASE_TS + 1199 * 1000).toISOString(),
    });
    expect(appendManyCalls).toEqual([1000, 200]);
    expect(costRows()).toBe(1200);
  });

  it('reports every event as a duplicate on a rerun and adds no row', async () => {
    const pacer = createCostWritePacer({ sleep: async () => {} });
    await recordAll(makeEvents(1200), { pacer });

    const rerun = await recordAll(makeEvents(1200), { pacer });

    expect(rerun).toEqual({ inserted: 0, duplicates: 1200, earliestEventTs: null, latestEventTs: null });
    expect(costRows()).toBe(1200);
  });

  it('dry run reports the inserts it would make and writes no row and no archive line', async () => {
    const result = await recordAll(makeEvents(5), { dryRun: true });

    expect(result).toMatchObject({ inserted: 5, duplicates: 0 });
    expect(costRows()).toBe(0);
    expect(appendManyCalls).toEqual([]);
  });

  it('two dry runs sharing one pacer count a repeated request id once', async () => {
    const pacer = createCostWritePacer();
    const first = await recordAll([makeEvent(1, { requestId: 'req-shared' })], { dryRun: true, pacer });
    const second = await recordAll([makeEvent(2, { requestId: 'req-shared' })], { dryRun: true, pacer });

    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);
    expect(second.duplicates).toBe(1);
  });

  it('adds no events-table row (no cost.event_recorded emit)', async () => {
    const before = eventRows();

    await recordAll(makeEvents(20), { pacer: createCostWritePacer({ sleep: async () => {} }) });

    expect(costRows()).toBe(20);
    expect(eventRows()).toBe(before);
  });

  it('writes account_key through the batched path (PAN-6056 column)', async () => {
    await recordAll(
      [makeEvent(1, { accountKey: 'codex:native' }), makeEvent(2)],
      { pacer: createCostWritePacer({ sleep: async () => {} }) },
    );

    const rows = odb.raw()
      .prepare('SELECT request_id, account_key FROM cost_events ORDER BY id')
      .all<{ request_id: string; account_key: string | null }>();
    expect(rows).toEqual([
      { request_id: 'req-1', account_key: 'codex:native' },
      { request_id: 'req-2', account_key: null },
    ]);
  });
});
