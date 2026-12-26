import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOverdeckDatabase, OVERDECK_TABLE_COUNT } from '../../../scripts/create-overdeck-db.js';
import { openDatabase, type SqliteDatabase } from '../../../src/lib/database/driver.js';
import {
  COST_AGENT_ROLLUP_GRAIN_SELECT_SQL,
  COST_AGENT_ROLLUP_V1_OBJECTS,
  ensureCostAgentRollup,
  installCostAgentRollup,
  readCostAgentRollupSnapshot,
} from '../../../src/lib/overdeck/cost-agent-rollup.js';
import {
  agentCostStatsSql,
  getAgentCostStats,
  getAgentCostStatsFullScan,
  getAgentCostsByIssue,
} from '../../../src/lib/overdeck/cost-agent-stats.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import { getOverdeckDatabasePath } from '../../../src/lib/overdeck/paths.js';

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-6484-agent-rollup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

type AgentRow = { agent_id: string; calls: number; billable_cost: number };

function rollupRows(db: SqliteDatabase): AgentRow[] {
  // billable_cost + billable_err is the Neumaier-compensated true total (PAN-6484).
  return db.prepare('SELECT agent_id, calls, billable_cost + billable_err AS billable_cost FROM cost_agent_rollup ORDER BY agent_id')
    .all<AgentRow>();
}

function expectRollupMatchesGrainSelect(db: SqliteDatabase): void {
  const rollup = rollupRows(db);
  const expected = db.prepare(`SELECT * FROM (${COST_AGENT_ROLLUP_GRAIN_SELECT_SQL}) ORDER BY agent_id`)
    .all<AgentRow>();
  expect(rollup.map((row) => row.agent_id)).toEqual(expected.map((row) => row.agent_id));
  rollup.forEach((row, index) => {
    const { billable_cost, ...integers } = row;
    const { billable_cost: wantCost, ...wantIntegers } = expected[index]!;
    expect(integers).toEqual(wantIntegers);
    expect(billable_cost).toBeCloseTo(wantCost, 9);
  });
}

const RAW_INSERT = `INSERT INTO cost_events
  (ts, issue_id, agent_id, cost, request_id, source_file)
  VALUES (?, ?, ?, ?, ?, ?)`;

let requestSeq = 0;

function insertRaw(
  db: SqliteDatabase,
  agentId: string | null,
  cost: number | null,
  sourceFile: string | null = 'claude-code',
  issueId: string | null = 'PAN-1',
): number {
  requestSeq += 1;
  const result = db.prepare(RAW_INSERT).run(1_000 + requestSeq, issueId, agentId, cost, `req-${requestSeq}`, sourceFile);
  return Number(result.lastInsertRowid);
}

describe('cost_agent_rollup install (PAN-6484)', () => {
  it('installs v1 objects on a fresh database and stays outside OVERDECK_TABLE_COUNT', () => {
    const dbPath = join(testHome, 'created.db');
    expect(createOverdeckDatabase({ dbPath })).toEqual({ dbPath, tableCount: OVERDECK_TABLE_COUNT });
    const created = openDatabase(dbPath);
    try {
      const names = created.prepare('SELECT name FROM sqlite_master').all<{ name: string }>().map((row) => row.name);
      expect(names).not.toContain('cost_agent_rollup');
    } finally {
      created.close();
    }

    const db = getOverdeckDatabase();
    const names = db.prepare('SELECT name FROM sqlite_master').all<{ name: string }>().map((row) => row.name);
    for (const name of COST_AGENT_ROLLUP_V1_OBJECTS) expect(names).toContain(name);
  });

  it('backfills pre-existing cost_events rows, ignores NULL agent_id, and excludes subscription-covered from billable_cost while keeping calls', () => {
    const db = getOverdeckDatabase();
    for (const name of ['cost_agent_rollup_ai_v1', 'cost_agent_rollup_au_v1', 'cost_agent_rollup_ad_v1']) {
      db.exec(`DROP TRIGGER ${name}`);
    }
    db.exec('DROP TABLE cost_agent_rollup');

    insertRaw(db, 'agent-1', 0.25);
    insertRaw(db, 'agent-1', 1.5);
    insertRaw(db, 'agent-2', 3.75, 'subscription-covered');
    insertRaw(db, null, 9.9);
    insertRaw(db, null, 1.1);

    expect(ensureCostAgentRollup(db)).toBe(true);
    expectRollupMatchesGrainSelect(db);
    const rows = rollupRows(db);
    expect(rows.map((row) => row.agent_id)).toEqual(['agent-1', 'agent-2']);
    expect(rows[0]).toMatchObject({ calls: 2 });
    expect(rows[0]!.billable_cost).toBeCloseTo(1.75, 9);
    expect(rows[1]).toMatchObject({ calls: 1, billable_cost: 0 });
  });

  it('maintains parity with COST_AGENT_ROLLUP_GRAIN_SELECT_SQL across INSERT, UPDATE (cost, source_file, agent_id moves, NULL transitions), and DELETE', () => {
    const db = getOverdeckDatabase();
    const a1 = insertRaw(db, 'agent-a', 0.25);
    const a2 = insertRaw(db, 'agent-a', 1.5);
    const b1 = insertRaw(db, 'agent-b', 3.75);
    const n1 = insertRaw(db, null, 0.4);
    expectRollupMatchesGrainSelect(db);

    // cost change in place
    db.prepare('UPDATE cost_events SET cost = 0.75 WHERE id = ?').run(a1);
    expectRollupMatchesGrainSelect(db);
    // source_file flips a row to subscription-covered (billable_cost drops, calls unchanged)
    db.prepare("UPDATE cost_events SET source_file = 'subscription-covered' WHERE id = ?").run(a1);
    expectRollupMatchesGrainSelect(db);
    // move a row between agents
    db.prepare("UPDATE cost_events SET agent_id = 'agent-b' WHERE id = ?").run(a2);
    expectRollupMatchesGrainSelect(db);
    // NULL -> value (new agent)
    db.prepare("UPDATE cost_events SET agent_id = 'agent-c' WHERE id = ?").run(n1);
    expectRollupMatchesGrainSelect(db);
    // value -> NULL empties agent-c, whose row must leave
    db.prepare('UPDATE cost_events SET agent_id = NULL WHERE id = ?').run(n1);
    expectRollupMatchesGrainSelect(db);
    expect(rollupRows(db).map((row) => row.agent_id)).not.toContain('agent-c');
    // issue_id-only update leaves the rollup untouched
    const before = rollupRows(db);
    db.prepare("UPDATE cost_events SET issue_id = 'PAN-2' WHERE id = ?").run(b1);
    expect(rollupRows(db)).toEqual(before);
    // delete the last row of agent-a (now subscription-covered, calls-only)
    db.prepare('DELETE FROM cost_events WHERE id = ?').run(a1);
    expectRollupMatchesGrainSelect(db);
    expect(rollupRows(db).map((row) => row.agent_id)).toEqual(['agent-b']);
    // delete a NULL-agent row
    db.prepare('DELETE FROM cost_events WHERE id = ?').run(n1);
    expectRollupMatchesGrainSelect(db);
    expect(rollupRows(db)).toHaveLength(1);
  });

  it('second call does not take the write lock', () => {
    const db = getOverdeckDatabase();
    const other = openDatabase(join(testHome, 'overdeck.db'));
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(ensureCostAgentRollup(db)).toBe(true);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
  });

  it('returns false without logging when cost_events is absent', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bare = openDatabase(join(testHome, 'bare.db'));
    try {
      expect(ensureCostAgentRollup(bare)).toBe(false);
    } finally {
      bare.close();
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('counts rows a second connection inserts between the snapshot and the install', () => {
    const db = getOverdeckDatabase();
    for (const name of ['cost_agent_rollup_ai_v1', 'cost_agent_rollup_au_v1', 'cost_agent_rollup_ad_v1']) {
      db.exec(`DROP TRIGGER ${name}`);
    }
    db.exec('DROP TABLE cost_agent_rollup');
    insertRaw(db, 'agent-1', 0.25);

    const snapshot = readCostAgentRollupSnapshot(db);

    const other = openDatabase(getOverdeckDatabasePath());
    try {
      other.prepare(RAW_INSERT).run(2000, 'PAN-1', 'agent-1', 1.5, 'req-second-1', 'claude-code');
      other.prepare(RAW_INSERT).run(2001, 'PAN-1', 'agent-2', 3.75, 'req-second-2', 'subscription-covered');
      other.prepare(RAW_INSERT).run(2002, 'PAN-1', 'agent-2', 0.5, 'req-second-3', 'claude-code');
    } finally {
      other.close();
    }

    db.exec('BEGIN IMMEDIATE');
    installCostAgentRollup(db, snapshot);
    db.exec('COMMIT');

    expectRollupMatchesGrainSelect(db);
    const rows = rollupRows(db);
    expect(rows.map((row) => row.agent_id)).toEqual(['agent-1', 'agent-2']);
    expect(rows[0]).toMatchObject({ calls: 2 });
    expect(rows[0]!.billable_cost).toBeCloseTo(1.75, 9);
    expect(rows[1]).toMatchObject({ calls: 2 });
    expect(rows[1]!.billable_cost).toBeCloseTo(0.5, 9);
  });

  it('a second connection can insert while the snapshot aggregate is read', () => {
    const db = getOverdeckDatabase();
    insertRaw(db, 'agent-1', 0.25);

    db.exec('BEGIN');
    try {
      db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM cost_events').get<{ id: number }>();

      const other = openDatabase(getOverdeckDatabasePath());
      try {
        other.exec('PRAGMA busy_timeout = 0');
        expect(() => other.prepare(RAW_INSERT).run(2000, 'PAN-1', 'agent-2', 1.5, 'req-concurrent', 'claude-code')).not.toThrow();
      } finally {
        other.close();
      }

      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });

  it('readCostAgentRollupSnapshot reads while another connection holds the writer (PAN-7044)', () => {
    const db = getOverdeckDatabase();
    insertRaw(db, 'agent-1', 0.25);
    db.pragma('busy_timeout = 0');
    const other = openDatabase(getOverdeckDatabasePath());
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(readCostAgentRollupSnapshot(db).folds.get('agent-1')?.calls).toBe(1);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
  });

  it('preserves the compensation term across a backfill boundary (PAN-6484 CodeRabbit)', () => {
    const db = getOverdeckDatabase();
    for (const name of ['cost_agent_rollup_ai_v1', 'cost_agent_rollup_au_v1', 'cost_agent_rollup_ad_v1']) {
      db.exec(`DROP TRIGGER ${name}`);
    }
    db.exec('DROP TABLE cost_agent_rollup');
    // Installing between the 3rd and 4th event must round the same way a
    // fresh SUM() over all four, or continuous trigger accumulation, would:
    // seeding billable_err = 0 from a grouped SUM() rounds this to $1.95
    // instead of $1.96 (confirmed with a standalone node:sqlite probe).
    insertRaw(db, 'agent-rounding', 1);
    insertRaw(db, 'agent-rounding', 0.5);
    insertRaw(db, 'agent-rounding', 0.255);

    expect(ensureCostAgentRollup(db)).toBe(true);
    insertRaw(db, 'agent-rounding', 0.2); // through the live AFTER INSERT trigger, post-install

    expectRollupMatchesGrainSelect(db);
    const row = rollupRows(db).find((r) => r.agent_id === 'agent-rounding');
    expect(row).toBeDefined();
    expect(Math.round(row!.billable_cost * 100)).toBe(196);
  });
});

describe('getAgentCostStats over cost_agent_rollup (PAN-6484)', () => {
  it('matches getAgentCostStatsFullScan across billable, subscription-covered-only, zero-cost, outside-window, and missing agents', () => {
    const db = getOverdeckDatabase();
    const nowMs = 10_000_000;
    const cutoff = nowMs - 30 * 60_000;
    // billable, recent
    db.prepare(RAW_INSERT).run(cutoff + 1_000, 'PAN-1', 'agent-billable', 0.25, 'req-b1', 'claude-code');
    db.prepare(RAW_INSERT).run(cutoff + 2_000, 'PAN-1', 'agent-billable', 1.5, 'req-b2', 'claude-code');
    // subscription-covered only (calls, zero billable cost), recent
    db.prepare(RAW_INSERT).run(cutoff + 1_000, 'PAN-1', 'agent-covered', 3.75, 'req-c1', 'subscription-covered');
    // zero-cost rows
    db.prepare(RAW_INSERT).run(cutoff + 1_000, 'PAN-1', 'agent-zero', null, 'req-z1', 'claude-code');
    // billable but outside the 30-minute window
    db.prepare(RAW_INSERT).run(cutoff - 1_000, 'PAN-1', 'agent-old', 5, 'req-o1', 'claude-code');

    const agentIds = ['agent-billable', 'agent-covered', 'agent-zero', 'agent-old', 'agent-missing'];
    const actual = getAgentCostStats({ agentIds, nowMs });
    expect(actual).toEqual(getAgentCostStatsFullScan({ agentIds, nowMs }));
    const byId = new Map(actual);
    expect(byId.get('agent-billable')).toEqual({ burnUsdPerHour: 3.5, hypotheticalUsdPerHour: 0, totalUsd: 1.75 });
    expect(byId.get('agent-covered')).toEqual({ burnUsdPerHour: 0, hypotheticalUsdPerHour: 7.5, totalUsd: 0 });
    expect(byId.get('agent-zero')).toEqual({ burnUsdPerHour: 0, hypotheticalUsdPerHour: 0, totalUsd: 0 });
    expect(byId.get('agent-old')).toEqual({ burnUsdPerHour: 0, hypotheticalUsdPerHour: 0, totalUsd: 5 });
    expect(byId.has('agent-missing')).toBe(false);
  });

  it('EXPLAIN QUERY PLAN of agentCostStatsSql(2) names cost_agent_rollup and contains idx_cost_agent_id (agent_id=? AND ts>?)', () => {
    const db = getOverdeckDatabase();
    const details = db.prepare(`EXPLAIN QUERY PLAN ${agentCostStatsSql(2)}`)
      .all<{ detail: string }>('agent-1', 'agent-2', 0, 'agent-1', 'agent-2')
      .map((row) => row.detail);
    expect(details.some((detail) => detail.includes('cost_agent_rollup'))).toBe(true);
    expect(details.some((detail) => detail.includes('idx_cost_agent_id'))).toBe(true);
    expect(details.some((detail) => detail.includes('SCAN cost_events'))).toBe(false);
  });

  it('getAgentCostStats reads the lifetime total and 30-minute window with one combined statement', () => {
    const db = getOverdeckDatabase();
    insertRaw(db, 'agent-1', 0.25);
    ensureCostAgentRollup(db); // install before spying, so the fast-path sqlite_master check is isolated
    const prepareSpy = vi.spyOn(db, 'prepare');
    getAgentCostStats({ agentIds: ['agent-1'], nowMs: 10_000_000 });
    // One call is ensureCostAgentRollup's already-installed sqlite_master check (installState);
    // the other is the combined agentCostStatsSql read. Only one statement ever reads cost data,
    // so the lifetime total and the window sum come from the same SQLite snapshot (PAN-6484).
    expect(prepareSpy).toHaveBeenCalledTimes(2);
    const dataReads = prepareSpy.mock.calls.filter(([sql]) => sql.includes('cost_agent_rollup') && sql.includes('FROM cost_events'));
    expect(dataReads).toHaveLength(1);
  });
});

describe('getAgentCostsByIssue (PAN-7320)', () => {
  it('groups agent, planning and strike ids by issue and leaves out other ids and zero costs', () => {
    const db = getOverdeckDatabase();
    insertRaw(db, 'agent-pan-1', 1);
    insertRaw(db, 'agent-pan-1', 0.123456);
    insertRaw(db, 'agent-pan-1-review-security', 0.5);
    insertRaw(db, 'planning-pan-1', 0.25);
    insertRaw(db, 'strike-min-888-slot-2', 2);
    insertRaw(db, 'conv-20261226-abc', 3);
    insertRaw(db, 'agent-pan-2', 0);
    insertRaw(db, 'agent-pan-3', 4, 'subscription-covered');

    expect(getAgentCostsByIssue()).toEqual({
      'PAN-1': { 'agent-pan-1': 1.1235, 'agent-pan-1-review-security': 0.5, 'planning-pan-1': 0.25 },
      'MIN-888': { 'strike-min-888-slot-2': 2 },
    });
  });
});
