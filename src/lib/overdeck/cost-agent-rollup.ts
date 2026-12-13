/**
 * Trigger-maintained per-agent billable cost rollup (PAN-6484).
 *
 * `cost_agent_rollup` holds one row per non-null `agent_id` of `cost_events`,
 * with the row count (`calls`) and summed billable cost (`billable_cost`,
 * excluding `source_file = 'subscription-covered'`). `getAgentCostStats` reads
 * lifetime totals from this table via primary-key lookup and scans `cost_events`
 * only for the last 30 minutes over `idx_cost_agent_id(agent_id, ts)`.
 *
 * Mirrors `src/lib/overdeck/cost-session-rollup.ts` (PAN-6436), except that the
 * history aggregate is read outside the write lock (it takes about 5 s on 2M
 * rows): only loading it, adding rows newer than its id watermark and creating
 * the three `_v1` triggers run under `BEGIN IMMEDIATE`. Called from
 * `ensureRuntimeIndexesSync`; intentionally excluded from
 * `0000_overdeck_init.sql` and `OVERDECK_TABLE_COUNT`.
 */

import type { SqliteDatabase } from '../database/driver.js';

export const COST_AGENT_ROLLUP_TABLE = 'cost_agent_rollup';

/** Every object the v1 install creates; the install is complete only when all exist. */
export const COST_AGENT_ROLLUP_V1_OBJECTS = [
  'cost_agent_rollup',
  'cost_agent_rollup_ai_v1',
  'cost_agent_rollup_au_v1',
  'cost_agent_rollup_ad_v1',
] as const;

/** The per-agent aggregate over `cost_events`; backfill source and test oracle. */
export const COST_AGENT_ROLLUP_GRAIN_SELECT_SQL = `SELECT agent_id,
       COUNT(*) AS calls,
       COALESCE(SUM(CASE WHEN source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(cost, 0) END), 0) AS billable_cost
FROM cost_events
WHERE agent_id IS NOT NULL
GROUP BY agent_id`;

const CREATE_TABLE_SQL = `CREATE TABLE \`cost_agent_rollup\` (
  \`agent_id\` text PRIMARY KEY NOT NULL,
  \`calls\` integer NOT NULL DEFAULT 0,
  \`billable_cost\` real NOT NULL DEFAULT 0
)`;

/** The same aggregate limited to ids at or below a watermark; read outside the write lock. */
const SNAPSHOT_SELECT_SQL = `SELECT agent_id,
       COUNT(*) AS calls,
       COALESCE(SUM(CASE WHEN source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(cost, 0) END), 0) AS billable_cost
FROM cost_events
WHERE agent_id IS NOT NULL AND id <= ?
GROUP BY agent_id`;

/** Rows inserted after the snapshot (AUTOINCREMENT ids only grow), added inside the lock. */
const DELTA_UPSERT_SQL = `INSERT INTO cost_agent_rollup (agent_id, calls, billable_cost)
SELECT agent_id,
       COUNT(*),
       COALESCE(SUM(CASE WHEN source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(cost, 0) END), 0)
FROM cost_events
WHERE agent_id IS NOT NULL AND id > ?
GROUP BY agent_id
ON CONFLICT(agent_id) DO UPDATE SET
  calls = calls + excluded.calls,
  billable_cost = billable_cost + excluded.billable_cost`;

const ROLLUP_TRIGGERS_SQL: Array<{ name: string; sql: string }> = [
  {
    name: 'cost_agent_rollup_ai_v1',
    sql: `CREATE TRIGGER \`cost_agent_rollup_ai_v1\` AFTER INSERT ON \`cost_events\`
WHEN NEW.agent_id IS NOT NULL BEGIN
  INSERT INTO cost_agent_rollup (agent_id, calls, billable_cost)
  VALUES (
    NEW.agent_id,
    1,
    CASE WHEN NEW.source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(NEW.cost, 0) END
  )
  ON CONFLICT(agent_id) DO UPDATE SET
    calls = calls + 1,
    billable_cost = billable_cost + excluded.billable_cost;
END`,
  },
  {
    name: 'cost_agent_rollup_au_v1',
    sql: `CREATE TRIGGER \`cost_agent_rollup_au_v1\`
AFTER UPDATE OF agent_id, source_file, cost
ON \`cost_events\` BEGIN
  UPDATE cost_agent_rollup SET
    calls = calls - 1,
    billable_cost = billable_cost - (CASE WHEN OLD.source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(OLD.cost, 0) END)
  WHERE OLD.agent_id IS NOT NULL AND agent_id = OLD.agent_id;
  DELETE FROM cost_agent_rollup
  WHERE OLD.agent_id IS NOT NULL AND agent_id = OLD.agent_id AND calls <= 0;
  INSERT INTO cost_agent_rollup (agent_id, calls, billable_cost)
  SELECT
    NEW.agent_id,
    1,
    CASE WHEN NEW.source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(NEW.cost, 0) END
  WHERE NEW.agent_id IS NOT NULL
  ON CONFLICT(agent_id) DO UPDATE SET
    calls = calls + 1,
    billable_cost = billable_cost + excluded.billable_cost;
END`,
  },
  {
    name: 'cost_agent_rollup_ad_v1',
    sql: `CREATE TRIGGER \`cost_agent_rollup_ad_v1\` AFTER DELETE ON \`cost_events\`
WHEN OLD.agent_id IS NOT NULL BEGIN
  UPDATE cost_agent_rollup SET
    calls = calls - 1,
    billable_cost = billable_cost - (CASE WHEN OLD.source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(OLD.cost, 0) END)
  WHERE agent_id = OLD.agent_id;
  DELETE FROM cost_agent_rollup
  WHERE agent_id = OLD.agent_id AND calls <= 0;
END`,
  },
];

type InstallState = 'no-cost-events' | 'installed' | 'missing';

function installState(db: SqliteDatabase): InstallState {
  const names = ['cost_events', ...COST_AGENT_ROLLUP_V1_OBJECTS];
  const found = new Set(
    db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${names.map(() => '?').join(', ')})`)
      .all<{ name: string }>(...names)
      .map((row) => row.name),
  );
  if (!found.has('cost_events')) return 'no-cost-events';
  return COST_AGENT_ROLLUP_V1_OBJECTS.every((name) => found.has(name)) ? 'installed' : 'missing';
}

export interface CostAgentRollupSnapshot {
  watermarkId: number;
  rows: Array<{ agent_id: string; calls: number; billable_cost: number }>;
}

/**
 * PAN-6484: aggregate history in one read transaction, without the write lock.
 * On 2.15M rows this takes about 5 s, longer than the 5 s busy timeout other
 * writers (the Claude cost hook) wait, so it must not run under BEGIN IMMEDIATE.
 */
export function readCostAgentRollupSnapshot(db: SqliteDatabase): CostAgentRollupSnapshot {
  db.exec('BEGIN'); // deferred: both reads see one WAL snapshot
  try {
    const watermarkId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM cost_events').get<{ id: number }>()?.id ?? 0;
    const rows = db.prepare(SNAPSHOT_SELECT_SQL)
      .all<{ agent_id: string; calls: number; billable_cost: number }>(watermarkId);
    db.exec('COMMIT');
    return { watermarkId, rows };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Load a snapshot and add every row newer than its watermark. Runs inside
 * BEGIN IMMEDIATE; holds the lock for about 8k row inserts plus the delta.
 * Correct because no code updates `agent_id`, `source_file` or `cost` of an
 * existing `cost_events` row or deletes one (only `issue_id` is updated, by
 * `reclassifyUnknownCostEvents`); a change to that rule needs a `_v2` install.
 */
export function installCostAgentRollup(db: SqliteDatabase, snapshot: CostAgentRollupSnapshot): void {
  for (const trigger of ROLLUP_TRIGGERS_SQL) db.exec(`DROP TRIGGER IF EXISTS \`${trigger.name}\``);
  db.exec(`DROP TABLE IF EXISTS \`${COST_AGENT_ROLLUP_TABLE}\``);
  db.exec(CREATE_TABLE_SQL);
  const insert = db.prepare('INSERT INTO cost_agent_rollup (agent_id, calls, billable_cost) VALUES (?, ?, ?)');
  for (const row of snapshot.rows) insert.run(row.agent_id, row.calls, row.billable_cost);
  db.prepare(DELTA_UPSERT_SQL).run(snapshot.watermarkId);
  for (const trigger of ROLLUP_TRIGGERS_SQL) db.exec(trigger.sql);
}

/**
 * Install the per-agent rollup once. Returns true when installed, false when
 * `cost_events` is absent (silently) or install failed (logged).
 */
export function ensureCostAgentRollup(db: SqliteDatabase): boolean {
  const state = installState(db);
  if (state === 'no-cost-events') return false;
  if (state === 'installed') return true;
  try {
    const snapshot = readCostAgentRollupSnapshot(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have finished the install while we read.
      if (installState(db) === 'missing') installCostAgentRollup(db, snapshot);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return true;
  } catch (error) {
    console.error(`[cost-agent-rollup] install failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
