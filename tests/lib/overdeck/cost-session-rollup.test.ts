import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOverdeckDatabase, OVERDECK_TABLE_COUNT } from '../../../scripts/create-overdeck-db.js';
import { openDatabase, type SqliteDatabase } from '../../../src/lib/database/driver.js';
import {
  COST_SESSION_ROLLUP_READ_SQL,
  getConversationLedgerCosts,
  getConversationLedgerCostsFullScan,
} from '../../../src/lib/overdeck/conversation-ledger-costs.js';
import {
  COST_SESSION_ROLLUP_GRAIN_SELECT_SQL,
  COST_SESSION_ROLLUP_V1_OBJECTS,
  ensureCostSessionRollup,
} from '../../../src/lib/overdeck/cost-session-rollup.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-6436-session-rollup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (originalOverdeckHome === undefined) {
    delete process.env.OVERDECK_HOME;
  } else {
    process.env.OVERDECK_HOME = originalOverdeckHome;
  }
  rmSync(testHome, { recursive: true, force: true });
});

type SessionRow = { session_id: string; calls: number; cost: number; tokens: number };

function rollupRows(db: SqliteDatabase): SessionRow[] {
  return db.prepare('SELECT session_id, calls, cost, tokens FROM cost_session_rollup ORDER BY session_id')
    .all<SessionRow>();
}

function expectRollupMatchesGrainSelect(db: SqliteDatabase): void {
  const rollup = rollupRows(db);
  const expected = db.prepare(`SELECT * FROM (${COST_SESSION_ROLLUP_GRAIN_SELECT_SQL}) ORDER BY session_id`)
    .all<SessionRow>();
  expect(rollup.map((row) => row.session_id)).toEqual(expected.map((row) => row.session_id));
  rollup.forEach((row, index) => {
    const { cost, ...integers } = row;
    const { cost: wantCost, ...wantIntegers } = expected[index]!;
    expect(integers).toEqual(wantIntegers);
    expect(cost).toBeCloseTo(wantCost, 6);
  });
}

const RAW_INSERT = `INSERT INTO cost_events
  (ts, issue_id, session_id, session_type, provider, model, input, output, cache_read, cache_write, cost, request_id)
  VALUES (?, ?, ?, 'work', 'anthropic', 'model-a', ?, ?, ?, ?, ?, ?)`;

let requestSeq = 0;

function insertRaw(
  db: SqliteDatabase,
  sessionId: string | null,
  cost: number | null,
  tokens: [number | null, number | null, number | null, number | null] = [100, 50, 10, 5],
  issueId: string | null = 'PAN-1',
): number {
  requestSeq += 1;
  const result = db.prepare(RAW_INSERT).run(1_000 + requestSeq, issueId, sessionId, ...tokens, cost, `req-${requestSeq}`);
  return Number(result.lastInsertRowid);
}

function insertConversation(db: SqliteDatabase, id: string, locators: string[]): number {
  db.prepare("INSERT INTO conversations (id, name, cwd, created_at) VALUES (?, ?, '/tmp', 0)").run(id, `conv-${id}`);
  for (const locator of locators) {
    db.prepare("INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, 'claude-code', ?, 0)")
      .run(id, locator);
  }
  return db.prepare('SELECT rowid AS rid FROM conversations WHERE id = ?').get<{ rid: number }>(id)!.rid;
}

function expectLedgerMapsClose(
  actual: Map<string, { cost: number; tokens: number }>,
  expected: Map<string, { cost: number; tokens: number }>,
): void {
  expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [key, want] of expected) {
    const got = actual.get(key)!;
    expect(got.tokens).toEqual(want.tokens);
    expect(got.cost).toBeCloseTo(want.cost, 6);
  }
}

describe('cost_session_rollup install (PAN-6436)', () => {
  it('installs v1 objects on a fresh database and stays outside OVERDECK_TABLE_COUNT', () => {
    const dbPath = join(testHome, 'created.db');
    expect(createOverdeckDatabase({ dbPath })).toEqual({ dbPath, tableCount: OVERDECK_TABLE_COUNT });
    const created = openDatabase(dbPath);
    try {
      const names = created.prepare('SELECT name FROM sqlite_master').all<{ name: string }>().map((row) => row.name);
      expect(names).not.toContain('cost_session_rollup');
    } finally {
      created.close();
    }

    const db = getOverdeckDatabase();
    const names = db.prepare('SELECT name FROM sqlite_master').all<{ name: string }>().map((row) => row.name);
    for (const name of COST_SESSION_ROLLUP_V1_OBJECTS) expect(names).toContain(name);
  });

  it('backfills pre-existing cost_events rows and ignores NULL session_id rows', () => {
    const db = getOverdeckDatabase();
    for (const name of ['cost_session_rollup_ai_v1', 'cost_session_rollup_au_v1', 'cost_session_rollup_ad_v1']) {
      db.exec(`DROP TRIGGER ${name}`);
    }
    db.exec('DROP TABLE cost_session_rollup');

    insertRaw(db, 's-1', 0.1);
    insertRaw(db, 's-1', 0.2, [1, 2, 3, 4]);
    insertRaw(db, 's-2', null, [null, 5, 5, 5]);
    insertRaw(db, null, 9.9);
    insertRaw(db, null, 1.1);

    expect(ensureCostSessionRollup(db)).toBe(true);
    expectRollupMatchesGrainSelect(db);
    const rows = rollupRows(db);
    expect(rows.map((row) => row.session_id)).toEqual(['s-1', 's-2']);
    expect(rows[0]).toMatchObject({ calls: 2, tokens: 175 });
    expect(rows[1]).toMatchObject({ calls: 1, tokens: 0, cost: 0 });
  });

  it('maintains parity with COST_SESSION_ROLLUP_GRAIN_SELECT_SQL across INSERT, UPDATE, and DELETE', () => {
    const db = getOverdeckDatabase();
    const a1 = insertRaw(db, 's-a', 0.1);
    const a2 = insertRaw(db, 's-a', 0.2);
    const b1 = insertRaw(db, 's-b', 0.3);
    const n1 = insertRaw(db, null, 0.4);
    expectRollupMatchesGrainSelect(db);

    // cost / token change in place
    db.prepare('UPDATE cost_events SET cost = 0.7, input = 1000 WHERE id = ?').run(a1);
    expectRollupMatchesGrainSelect(db);
    // move a row between sessions
    db.prepare("UPDATE cost_events SET session_id = 's-b' WHERE id = ?").run(a2);
    expectRollupMatchesGrainSelect(db);
    // NULL -> value (new session)
    db.prepare("UPDATE cost_events SET session_id = 's-c' WHERE id = ?").run(n1);
    expectRollupMatchesGrainSelect(db);
    // value -> NULL empties s-c, whose row must leave
    db.prepare('UPDATE cost_events SET session_id = NULL WHERE id = ?').run(n1);
    expectRollupMatchesGrainSelect(db);
    expect(rollupRows(db).map((row) => row.session_id)).not.toContain('s-c');
    // issue_id-only update leaves the rollup untouched
    const before = rollupRows(db);
    db.prepare("UPDATE cost_events SET issue_id = 'PAN-2' WHERE id = ?").run(b1);
    expect(rollupRows(db)).toEqual(before);
    // delete the last row of s-a
    db.prepare('DELETE FROM cost_events WHERE id = ?').run(a1);
    expectRollupMatchesGrainSelect(db);
    expect(rollupRows(db).map((row) => row.session_id)).toEqual(['s-b']);
    // delete a NULL-session row
    db.prepare('DELETE FROM cost_events WHERE id = ?').run(n1);
    expectRollupMatchesGrainSelect(db);
    expect(rollupRows(db)).toHaveLength(1);
  });

  it('second call does not take the write lock', () => {
    const db = getOverdeckDatabase();
    const other = openDatabase(join(testHome, 'overdeck.db'));
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(ensureCostSessionRollup(db)).toBe(true);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
  });

  it('returns false without logging when cost_events is absent', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bare = openDatabase(join(testHome, 'bare.db'));
    try {
      expect(ensureCostSessionRollup(bare)).toBe(false);
    } finally {
      bare.close();
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('getConversationLedgerCosts over cost_session_rollup (PAN-6436)', () => {
  it('matches getConversationLedgerCostsFullScan across multi-locator conversations', () => {
    const db = getOverdeckDatabase();
    const multi = insertConversation(db, 'c-multi', ['loc-1', 'loc-2', 'loc-3']);
    const single = insertConversation(db, 'c-single', ['loc-4']);
    insertConversation(db, 'c-empty', ['loc-none']);
    insertRaw(db, 'loc-1', 0.1);
    insertRaw(db, 'loc-1', 0.2);
    insertRaw(db, 'loc-2', 0.3, [null, 1, 1, 1]);
    insertRaw(db, 'loc-3', null);
    insertRaw(db, 'loc-4', 1.5, [10, 20, 30, 40]);
    insertRaw(db, 'orphan', 5);
    insertRaw(db, null, 7);

    const ledger = getConversationLedgerCosts();
    expectLedgerMapsClose(ledger, getConversationLedgerCostsFullScan());
    expect([...ledger.keys()].sort()).toEqual([String(multi), String(single)].sort());
    expect(ledger.get(String(multi))!.tokens).toBe(495);
    expect(ledger.get(String(single))).toEqual({ cost: 1.5, tokens: 100 });
  });

  it('the ledger read plan never touches cost_events', () => {
    const db = getOverdeckDatabase();
    const details = db.prepare(`EXPLAIN QUERY PLAN ${COST_SESSION_ROLLUP_READ_SQL}`)
      .all<{ detail: string }>()
      .map((row) => row.detail);
    expect(details.some((detail) => detail.includes('cost_session_rollup'))).toBe(true);
    expect(details.some((detail) => detail.includes('cost_events'))).toBe(false);
  });
});
