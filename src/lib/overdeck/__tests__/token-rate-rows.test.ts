import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../tests/helpers/overdeck-test-db.js';
import {
  readTokenRateRows,
  TOKEN_RATE_SEED_SQL,
  TOKEN_RATE_TAIL_LIMIT,
  TOKEN_RATE_TAIL_SQL,
} from '../token-rate-rows.js';

describe('readTokenRateRows (PAN-7208)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  /** Insert as the cost writers do: a request id already in the ledger adds nothing. */
  function insert(ts: number, output: number, requestId: string | null = null): void {
    odb.raw()
      .prepare(`INSERT OR IGNORE INTO cost_events (ts, agent_id, session_type, provider, output, request_id)
        VALUES (?, 'conv-a', 'conversation', 'anthropic', ?, ?)`)
      .run(ts, output, requestId);
  }

  function plan(sql: string, ...params: number[]): string {
    const steps = odb.raw().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
    return steps.map((step) => step.detail).join('\n');
  }

  it('seeds with the rows in the window and the highest id of the table', () => {
    insert(2_000, 20);
    insert(3_000, 30);
    insert(1_000, 10); // the newest id lies outside the window

    const result = readTokenRateRows({ kind: 'seed', sinceMs: 2_000 });

    expect(result.rows.map((row) => row.output).sort()).toEqual([20, 30]);
    expect(result).toMatchObject({ lastId: 3, reseed: false });
  });

  it('returns every column, with 0 for a missing number', () => {
    insert(2_000, 20);

    expect(readTokenRateRows({ kind: 'seed', sinceMs: 0 }).rows.map((row) => ({ ...row }))).toEqual([{
      id: 1, ts: 2_000, agentId: 'conv-a', sessionType: 'conversation', provider: 'anthropic',
      input: 0, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0,
    }]);
  });

  it('gives an empty ledger the last id 0', () => {
    expect(readTokenRateRows({ kind: 'seed', sinceMs: 0 })).toEqual({ rows: [], lastId: 0, reseed: false });
  });

  it('tails only the new rows, and a request id written twice only once', () => {
    insert(1_000, 10, 'req-1');
    const { lastId } = readTokenRateRows({ kind: 'seed', sinceMs: 0 });

    insert(2_000, 20, 'req-2');
    insert(2_000, 20, 'req-2');
    insert(500, 5, 'req-3'); // late: an old ts under a new id

    const tail = readTokenRateRows({ kind: 'tail', afterId: lastId });
    expect(tail.rows.map((row) => row.output)).toEqual([20, 5]);
    expect(tail.reseed).toBe(false);

    expect(readTokenRateRows({ kind: 'tail', afterId: tail.lastId })).toEqual({ rows: [], lastId: tail.lastId, reseed: false });
  });

  it('asks for a reseed when a backfill added 5,000 rows, and not at one fewer', () => {
    odb.raw().exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${TOKEN_RATE_TAIL_LIMIT - 1})
      INSERT INTO cost_events (ts, output) SELECT i, 1 FROM n`);
    expect(readTokenRateRows({ kind: 'tail', afterId: 0 })).toMatchObject({ lastId: TOKEN_RATE_TAIL_LIMIT - 1, reseed: false });

    insert(1, 1);
    expect(readTokenRateRows({ kind: 'tail', afterId: 0 })).toEqual({ rows: [], lastId: 0, reseed: true });
  });

  it('asks for a reseed when the database was replaced', () => {
    insert(1_000, 10);
    expect(readTokenRateRows({ kind: 'tail', afterId: 900 })).toEqual({ rows: [], lastId: 900, reseed: true });
  });

  it('reads through the ts index and the primary key, never the whole table', () => {
    expect(plan(TOKEN_RATE_SEED_SQL, 0, 1)).toContain('cost_ts_idx');
    expect(plan(TOKEN_RATE_TAIL_SQL, 0)).toMatch(/SEARCH cost_events USING INTEGER PRIMARY KEY/);
  });
});
