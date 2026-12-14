/**
 * PAN-6519: the delivery metrics cost query, on an in-memory cost_events table.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../../../lib/database/driver.js';
import { listDeliveryCostRowsJob } from '../delivery-cost-rows-job.js';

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
