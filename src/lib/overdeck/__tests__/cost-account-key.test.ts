import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Effect, Layer } from 'effect';

import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../tests/helpers/overdeck-test-db.js';
import { CostArchive, EventBus, closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';
import { CostResolver, CostResolverLive, CostWriter, CostWriterLive, type CostEvent } from '../cost.js';
import { insertCostEvent } from '../cost-sync.js';
import { toOverdeckCostEvent } from '../../costs/sync-wal.js';
import { toOverdeckCostEvent as reconcilerEvent } from '../../costs/reconciler.js';

function makeWriterLayer(odb: OverdeckTestDb) {
  const busLayer = Layer.succeed(
    EventBus,
    EventBus.of({
      emit: () => Effect.sync(() => 0),
      readFrom: () => Effect.succeed([]),
      getLatestSequence: Effect.succeed(0),
      stream: undefined as never,
    }),
  );
  const archiveLayer = Layer.succeed(
    CostArchive,
    CostArchive.of({ append: () => Effect.sync(() => undefined), appendMany: () => Effect.sync(() => undefined) }),
  );
  return CostWriterLive.pipe(
    Layer.provide(odb.dbLayer),
    Layer.provide(busLayer),
    Layer.provide(archiveLayer),
  );
}

function writerEvent(overrides: Partial<CostEvent> = {}): CostEvent {
  return {
    ts: new Date('2026-12-05T10:00:00.000Z'),
    issueId: null,
    agentId: 'agent-pan-1',
    sessionId: 'sess-1',
    sessionType: 'work',
    provider: 'openai',
    model: 'gpt-5.5',
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.01,
    requestId: 'req-writer',
    sourceFile: null,
    ...overrides,
  };
}

function columnNames(): string[] {
  return getOverdeckDatabase()
    .prepare('PRAGMA table_info(cost_events)')
    .all<{ name: string }>()
    .map((row) => row.name);
}

describe('cost_events.account_key (PAN-6056)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('exists on a fresh database', () => {
    expect(columnNames()).toContain('account_key');
  });

  it('is added to a database created before the column existed', () => {
    getOverdeckDatabase().exec('ALTER TABLE cost_events DROP COLUMN account_key');
    expect(columnNames()).not.toContain('account_key');
    closeOverdeckDatabase();
    expect(columnNames()).toContain('account_key');
  });

  it('insertCostEvent stores accountKey and leaves legacy rows NULL', () => {
    const base = { ts: '2026-12-05T10:00:00.000Z', type: 'cost' as const, agentId: 'a', issueId: 'PAN-1', sessionType: 'work', provider: 'openai', model: 'gpt-5.5', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 };
    insertCostEvent({ ...base, requestId: 'with-key', accountKey: 'codex:native' });
    insertCostEvent({ ...base, requestId: 'without-key' });
    const rows = odb.raw()
      .prepare('SELECT account_key FROM cost_events ORDER BY id')
      .all<{ account_key: string | null }>();
    expect(rows.map((row) => row.account_key)).toEqual(['codex:native', null]);
  });

  it('CostWriter.record stores accountKey and CostResolver.recent() reads it back', async () => {
    await Effect.runPromise(
      CostWriter.use((w) => w.record(writerEvent({ accountKey: 'codex:native' }))).pipe(
        Effect.provide(makeWriterLayer(odb)),
      ),
    );
    const recent = await Effect.runPromise(
      CostResolver.use((r) => r.recent(10)).pipe(Effect.provide(CostResolverLive.pipe(Layer.provide(odb.dbLayer)))),
    );
    const row = odb.raw()
      .prepare('SELECT account_key FROM cost_events WHERE request_id = ?')
      .get<{ account_key: string | null }>('req-writer');
    expect(row?.account_key).toBe('codex:native');
    expect(recent[0]?.accountKey).toBe('codex:native');
  });
});

describe('sync-wal toOverdeckCostEvent (PAN-6056)', () => {
  it('keeps accountKey from the WAL row', () => {
    const mapped = toOverdeckCostEvent(
      { ts: '2026-12-05T10:00:00.000Z', type: 'cost', agentId: 'a', issueId: 'PAN-1', sessionType: 'work', provider: 'anthropic', model: 'claude-opus-5-5', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01, accountKey: 'claude:pool' },
      '/wal.jsonl',
    );
    expect(mapped.accountKey).toBe('claude:pool');
  });
});

describe('cost_events.cache_write_1h and context_tokens (PAN-7459)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('are added to a database created before the columns existed', () => {
    for (const column of ['cache_write_1h', 'context_tokens']) getOverdeckDatabase().exec(`ALTER TABLE cost_events DROP COLUMN ${column}`);
    expect(columnNames()).not.toContain('context_tokens');
    closeOverdeckDatabase();
    expect(columnNames()).toEqual(expect.arrayContaining(['cache_write_1h', 'context_tokens']));
  });

  it('are stored by record() and recordAll(), and recent() reads them back', async () => {
    await Effect.runPromise(
      CostWriter.use((w) => Effect.gen(function* () {
        yield* w.record(writerEvent({ requestId: 'one', cacheWrite1h: 0, contextTokens: 12 }));
        yield* w.recordAll([writerEvent({ requestId: 'two', cacheWrite1h: 7, contextTokens: 34 }), writerEvent({ requestId: 'three' })]);
      })).pipe(Effect.provide(makeWriterLayer(odb))),
    );
    const recent = await Effect.runPromise(
      CostResolver.use((r) => r.recent(10)).pipe(Effect.provide(CostResolverLive.pipe(Layer.provide(odb.dbLayer)))),
    );
    expect(Object.fromEntries(recent.map((row) => [row.requestId, [row.cacheWrite1h, row.contextTokens]]))).toEqual({
      one: [0, 12], two: [7, 34], three: [null, null],
    });
  });

  it('pass through the WAL and reconciler mappers with the correction fields', () => {
    const event = {
      ts: '2026-12-26T10:00:00.000Z', type: 'cost' as const, agentId: 'a', issueId: 'PAN-1', sessionType: 'work', provider: 'anthropic', model: 'claude-opus-5-6',
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5, cacheWrite1h: 100, contextTokens: 5, correction: 'cache-ttl' as const, cacheWriteKnown: 120,
    };
    const fields = { cacheWrite1h: 100, contextTokens: 5, correction: 'cache-ttl', cacheWriteKnown: 120 };
    expect(toOverdeckCostEvent(event, '/wal.jsonl')).toMatchObject(fields);
    expect(reconcilerEvent(event, 'reconciler:x')).toMatchObject(fields);
  });
});
