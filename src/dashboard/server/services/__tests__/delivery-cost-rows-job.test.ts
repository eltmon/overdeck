/**
 * PAN-6519: the delivery metrics cost query, on an in-memory cost_events table.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../../../lib/database/driver.js';
import { ensureCostIssueDayRollup } from '../../../../lib/overdeck/cost-issue-day-rollup.js';
import { listDeliveryCostRowsJob, type DeliveryCostRow } from '../delivery-cost-rows-job.js';

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase(':memory:');
  db.exec('CREATE TABLE cost_events (id integer PRIMARY KEY AUTOINCREMENT, ts integer NOT NULL, issue_id text, cost real, account_key text)');
  const insert = db.prepare('INSERT INTO cost_events (ts, issue_id, cost, account_key) VALUES (?, ?, ?, ?)');
  insert.run(100, 'pan-1', 1.5, 'api');
  insert.run(200, 'PAN-1', 2, 'api');
  insert.run(300, 'PAN-1', 0, 'claude:native');
  insert.run(400, 'PAN-1', 4, null);
  insert.run(500, 'MIN-2', 8, 'api');
  insert.run(5_000, 'PAN-3', 16, 'api');
  insert.run(600, null, 32, 'api');
  insert.run(700, 'F29698', 64, 'api');
  insert.run(800, 'FOO-1', 128, 'api');
});

afterEach(() => db.close());

describe('listDeliveryCostRowsJob', () => {
  it('groups window cost by upper-case issue and account key within the prefixes', () => {
    const rows = listDeliveryCostRowsJob({ prefixes: ['PAN'], startMs: 0, endMs: 1_000 }, db);
    expect(rows.sort((a, b) => String(a.accountKey).localeCompare(String(b.accountKey)))).toEqual([
      { issueId: 'PAN-1', accountKey: 'api', cost: 3.5, unpriced: 0, firstTs: 100, lastTs: 200 },
      { issueId: 'PAN-1', accountKey: 'claude:native', cost: 0, unpriced: 1, firstTs: 300, lastTs: 300 },
      { issueId: 'PAN-1', accountKey: null, cost: 4, unpriced: 0, firstTs: 400, lastTs: 400 },
    ]);
  });

  it('reads every prefix and skips rows without an issue when no prefix is known', () => {
    expect(listDeliveryCostRowsJob({ prefixes: ['PAN', 'MIN'], startMs: 0, endMs: 1_000 }, db).map((row) => row.issueId).sort())
      .toEqual(['MIN-2', 'PAN-1', 'PAN-1', 'PAN-1']);
    expect(listDeliveryCostRowsJob({ prefixes: [], startMs: 0, endMs: 10_000 }, db).map((row) => row.issueId).sort())
      .toEqual(['F29698', 'FOO-1', 'MIN-2', 'PAN-1', 'PAN-1', 'PAN-1', 'PAN-3']);
  });

  it('includes Rally-form ids of a Rally prefix and no other project ids', () => {
    expect(listDeliveryCostRowsJob({ prefixes: ['F'], startMs: 0, endMs: 1_000 }, db)).toEqual([
      { issueId: 'F29698', accountKey: 'api', cost: 64, unpriced: 0, firstTs: 700, lastTs: 700 },
    ]);
  });
});

describe('listDeliveryCostRowsJob with the day rollup (PAN-7371)', () => {
  const DAY = 86_400_000;
  const D1 = Date.parse('2026-12-01T00:00:00.000Z');
  const HOUR = 3_600_000;
  const sorted = (rows: DeliveryCostRow[]) =>
    [...rows].sort((a, b) => a.issueId.localeCompare(b.issueId) || String(a.accountKey).localeCompare(String(b.accountKey)));

  beforeEach(() => {
    const insert = db.prepare('INSERT INTO cost_events (ts, issue_id, cost, account_key) VALUES (?, ?, ?, ?)');
    for (let hour = 0; hour < 5 * 24; hour += 3) {
      const ts = D1 + hour * HOUR + 1;
      insert.run(ts, hour % 2 ? 'PAN-1' : 'pan-1', 0.25, 'api');
      insert.run(ts + 1, 'PAN-1', 0.5, null);
      insert.run(ts + 2, 'PAN-2', hour % 4 ? null : 0, 'claude:native');
      insert.run(ts + 3, 'F29698', 1, 'api');
      insert.run(ts + 4, 'MIN-2', 2, 'api');
      insert.run(ts + 5, null, 4, 'api');
      insert.run(ts + 6, 'CONVERSATIONS', 8, 'api');
      insert.run(ts + 7, 'PAN-x', 8, 'api');
    }
  });

  it.each([
    ['inside a day', D1 + 13 * HOUR, D1 + 4 * DAY + 23 * HOUR],
    ['at the first millisecond of a day', D1 + DAY, D1 + 4 * DAY + 23 * HOUR],
    ['at the last millisecond of a day', D1 + 2 * DAY - 1, D1 + 4 * DAY + 23 * HOUR],
    ['before every row', 0, D1 + 5 * DAY],
    ['on the day it ends', D1 + 4 * DAY + 4 * HOUR, D1 + 4 * DAY + 16 * HOUR],
    ['inside a day, before later rows of its last day', D1 + 13 * HOUR, D1 + 3 * DAY + 13 * HOUR],
    ['on the day before it ends', D1 + 2 * DAY + 5 * HOUR, D1 + 3 * DAY + 13 * HOUR],
  ])('answers the same rows for a window that starts %s', (_name, startMs, endMs) => {
    const queries = [['PAN'], ['PAN', 'MIN'], ['F'], []].map((prefixes) => ({ prefixes, startMs, endMs }));
    const without = queries.map((query) => sorted(listDeliveryCostRowsJob(query, db)));
    expect(without[0]!.map((row) => row.accountKey)).toContain(null);
    expect(ensureCostIssueDayRollup(db)).toBe(true);
    expect(queries.map((query) => sorted(listDeliveryCostRowsJob(query, db)))).toEqual(without);
  });

  it('reads the later days from the rollup', () => {
    ensureCostIssueDayRollup(db);
    db.prepare("UPDATE cost_issue_day_rollup SET cost = 100 WHERE issue_key = 'MIN-2' AND day = ?").run(D1 / DAY + 2);
    const rows = listDeliveryCostRowsJob({ prefixes: ['MIN'], startMs: D1 + 2 * DAY - 1, endMs: D1 + 3 * DAY }, db);
    expect(rows.map((row) => row.cost)).toEqual([100]);
  });
});
