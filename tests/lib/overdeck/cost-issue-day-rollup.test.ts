/**
 * PAN-7371: the per-issue, per-day cost rollup, on a real overdeck.db with the
 * real cost writer (`insertCostEvent`, INSERT OR IGNORE).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../../src/lib/database/driver.js';
import {
  COST_ISSUE_DAY_ROLLUP_GROUP_SELECT_SQL,
  COST_ISSUE_DAY_ROLLUP_V1_OBJECTS,
  ensureCostIssueDayRollup,
  hasCostIssueDayRollup,
  installCostIssueDayRollup,
  readCostIssueDayRollupSnapshot,
} from '../../../src/lib/overdeck/cost-issue-day-rollup.js';
import { insertCostEvent } from '../../../src/lib/overdeck/cost-sync.js';
import { openOverdeckDatabaseForInsert } from '../../../src/lib/overdeck/insert-only-db.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';

const DAY = 86_400_000;
const D1 = Date.parse('2026-12-01T00:00:00.000Z');

interface GroupRow {
  day: number;
  issue_key: string;
  account_key: string;
  cost: number;
  unpriced: number;
  first_ts: number;
  last_ts: number;
}

let odb: OverdeckTestDb;
let db: SqliteDatabase;
let requestSeq = 0;

beforeEach(() => {
  odb = setupOverdeckTestDb();
  db = odb.raw();
}, 30_000); // the first call builds the template database, 5 s on a busy disk

afterEach(() => {
  vi.restoreAllMocks();
  teardownOverdeckTestDb(odb);
});

const INSERT_SQL = 'INSERT INTO cost_events (ts, issue_id, account_key, cost, request_id) VALUES (?, ?, ?, ?, ?)';

function insert(ts: number, issueId: string | null, accountKey: string | null, cost: number | null, target = db): number {
  requestSeq += 1;
  return Number(target.prepare(INSERT_SQL).run(ts, issueId, accountKey, cost, `req-${requestSeq}`).lastInsertRowid);
}

function seed(): void {
  insert(D1 + 5, 'PAN-1', 'api', 0.25);
  insert(D1 + 1, 'pan-1', 'api', 0.5);
  insert(D1 + 9, 'PAN-1', null, 2);
  insert(D1 + 7, 'PAN-1', 'claude:native', 0);
  insert(D1 + 8, 'PAN-1', 'claude:native', null);
  insert(D1 + DAY - 1, 'PAN-2', 'api', 4);
  insert(D1 + DAY, 'PAN-2', 'api', 8);
  insert(D1 + 3, 'F29698', 'api', 16);
}

const ORDER = 'ORDER BY day, issue_key, account_key';
const rollup = (): GroupRow[] => db.prepare(`SELECT * FROM cost_issue_day_rollup ${ORDER}`).all<GroupRow>();
const fresh = (): GroupRow[] => db.prepare(`SELECT * FROM (${COST_ISSUE_DAY_ROLLUP_GROUP_SELECT_SQL}) ${ORDER}`).all<GroupRow>();

/** Every cost in this file is a sum of powers of two, so the comparison is exact. */
function expectRollupIsFresh(): void {
  expect(rollup()).toEqual(fresh());
}

describe('cost_issue_day_rollup: install', () => {
  it('is not created by opening overdeck.db', () => {
    const names = db.prepare('SELECT name FROM sqlite_master').all<{ name: string }>().map((row) => row.name);
    expect(names).toContain('cost_agent_rollup');
    for (const name of COST_ISSUE_DAY_ROLLUP_V1_OBJECTS) expect(names).not.toContain(name);
    expect(hasCostIssueDayRollup(db)).toBe(false);
  });

  it('fills one row per UTC day, upper-case issue and account, with NULL as the empty account', () => {
    seed();
    expect(ensureCostIssueDayRollup(db)).toBe(true);
    expect(hasCostIssueDayRollup(db)).toBe(true);
    const day = D1 / DAY;
    expect(rollup()).toEqual([
      { day, issue_key: 'F29698', account_key: 'api', cost: 16, unpriced: 0, first_ts: D1 + 3, last_ts: D1 + 3 },
      { day, issue_key: 'PAN-1', account_key: '', cost: 2, unpriced: 0, first_ts: D1 + 9, last_ts: D1 + 9 },
      { day, issue_key: 'PAN-1', account_key: 'api', cost: 0.75, unpriced: 0, first_ts: D1 + 1, last_ts: D1 + 5 },
      { day, issue_key: 'PAN-1', account_key: 'claude:native', cost: 0, unpriced: 2, first_ts: D1 + 7, last_ts: D1 + 8 },
      { day, issue_key: 'PAN-2', account_key: 'api', cost: 4, unpriced: 0, first_ts: D1 + DAY - 1, last_ts: D1 + DAY - 1 },
      { day: day + 1, issue_key: 'PAN-2', account_key: 'api', cost: 8, unpriced: 0, first_ts: D1 + DAY, last_ts: D1 + DAY },
    ]);
    expectRollupIsFresh();
  });

  it('leaves out rows without an issue and buckets without a digit', () => {
    insert(D1, null, 'api', 1);
    insert(D1, 'UNKNOWN', 'api', 1);
    ensureCostIssueDayRollup(db);
    insert(D1, 'CONVERSATIONS', 'api', 1);
    insert(D1, null, 'api', 1);
    expect(rollup()).toEqual([]);
  });

  it('records a row added between the snapshot and the write lock exactly once', () => {
    seed();
    const snapshot = readCostIssueDayRollupSnapshot(db);
    const other = openDatabase(odb.dbPath);
    try {
      insert(D1 + 2, 'PAN-1', 'api', 32, other); // a group of the snapshot
      insert(D1 + 2 * DAY, 'PAN-3', null, 64, other); // a new group
      insert(D1 + 2, 'UNKNOWN', 'api', 1, other);
    } finally {
      other.close();
    }
    db.exec('BEGIN IMMEDIATE');
    installCostIssueDayRollup(db, snapshot);
    db.exec('COMMIT');
    expectRollupIsFresh();
    expect(rollup().find((row) => row.issue_key === 'PAN-1' && row.account_key === 'api')?.cost).toBe(32.75);
    insert(D1 + 4, 'PAN-1', 'api', 128);
    expectRollupIsFresh();
  });

  it('takes no write lock once it is installed', () => {
    ensureCostIssueDayRollup(db);
    db.pragma('busy_timeout = 0');
    const other = openDatabase(odb.dbPath);
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(ensureCostIssueDayRollup(db)).toBe(true);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
  });

  it('answers false and leaves nothing behind when the fill fails, and fills at the next call', () => {
    seed();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.pragma('busy_timeout = 0');
    const other = openDatabase(odb.dbPath);
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(ensureCostIssueDayRollup(db)).toBe(false);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(hasCostIssueDayRollup(db)).toBe(false);
    expect(ensureCostIssueDayRollup(db)).toBe(true);
    expectRollupIsFresh();
  });

  it('answers false without a log when there is no cost_events table', () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bare = openDatabase(':memory:');
    try {
      expect(ensureCostIssueDayRollup(bare)).toBe(false);
    } finally {
      bare.close();
    }
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('is filled again when a trigger is missing', () => {
    seed();
    ensureCostIssueDayRollup(db);
    db.exec('DROP TRIGGER cost_issue_day_rollup_ai_v1');
    insert(D1 + 6, 'PAN-1', 'api', 256);
    expect(hasCostIssueDayRollup(db)).toBe(false);
    expect(ensureCostIssueDayRollup(db)).toBe(true);
    expectRollupIsFresh();
  });
});

describe('cost_issue_day_rollup: triggers', () => {
  beforeEach(() => {
    seed();
    ensureCostIssueDayRollup(db);
  });

  const event = (requestId: string, cost: number, ts = D1 + 4) => ({
    ts: new Date(ts).toISOString(), issueId: 'PAN-1', accountKey: 'api', cost, requestId,
    input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
  }) as Parameters<typeof insertCostEvent>[0];

  it('adds a row of the cost writer and ignores a request it already has', () => {
    expect(insertCostEvent(event('writer-1', 32), db)).toBe(true);
    expectRollupIsFresh();
    const before = rollup();
    expect(insertCostEvent(event('writer-1', 64), db)).toBe(false);
    expect(rollup()).toEqual(before);
    expect(insertCostEvent(event('writer-2', 0, D1 + 3 * DAY), db)).toBe(true);
    expectRollupIsFresh();
  });

  it('adds a row of the cost hook, which writes through its own insert-only connection', () => {
    const hook = openOverdeckDatabaseForInsert(odb.dbPath)!;
    try {
      expect(insertCostEvent(event('hook-1', 32), hook)).toBe(true);
      expect(insertCostEvent(event('hook-1', 32), hook)).toBe(false);
    } finally {
      hook.close();
    }
    expectRollupIsFresh();
    expect(rollup().find((row) => row.issue_key === 'PAN-1' && row.account_key === 'api')?.cost).toBe(32.75);
  });

  it('follows an update of the cost, time, account and issue', () => {
    const id = insert(D1 + 10, 'PAN-1', 'api', 32); // the last time of its group
    const update = (sql: string) => {
      db.prepare(`UPDATE cost_events SET ${sql} WHERE id = ?`).run(id);
      expectRollupIsFresh();
    };
    update('cost = 64');
    update('cost = NULL');
    update(`ts = ${D1 + 2}`); // same group, other times
    update(`ts = ${D1 + 5 * DAY}`);
    update('account_key = NULL');
    update("issue_id = 'pan-9'");
    update("issue_id = 'PAN-9'"); // the same group in other letters
    update("issue_id = 'UNKNOWN'");
    expect(rollup().map((row) => row.issue_key)).not.toContain('PAN-9');
    update("issue_id = 'PAN-2'");
    update('issue_id = NULL');
    update("issue_id = 'PAN-7'"); // from no issue, on the same day and account
    expect(rollup().map((row) => row.issue_key)).toContain('PAN-7');
  });

  it('follows an update that the statement would ignore on a conflict', () => {
    const id = insert(D1 + 10, 'PAN-1', 'api', 32);
    db.prepare('UPDATE OR IGNORE cost_events SET cost = 64 WHERE id = ?').run(id);
    expectRollupIsFresh();
    db.prepare('UPDATE OR IGNORE cost_events SET ts = ? WHERE id = ?').run(D1 + DAY, id);
    expectRollupIsFresh();
  });

  it('follows a delete, also of the last row of a group', () => {
    const id = insert(D1 + 10, 'PAN-1', 'api', 32);
    db.prepare('DELETE FROM cost_events WHERE id = ?').run(id);
    expectRollupIsFresh();
    db.prepare("DELETE FROM cost_events WHERE issue_id = 'F29698'").run();
    expectRollupIsFresh();
    expect(rollup().map((row) => row.issue_key)).not.toContain('F29698');
  });
});
