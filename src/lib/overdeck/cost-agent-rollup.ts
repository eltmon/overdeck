/**
 * Trigger-maintained per-agent billable cost rollup (PAN-6484).
 *
 * `cost_agent_rollup` holds one row per non-null `agent_id` of `cost_events`,
 * with the row count (`calls`) and summed billable cost (`billable_cost` plus
 * `billable_err`, excluding `source_file = 'subscription-covered'`).
 * `getAgentCostStats` reads lifetime totals from this table via primary-key
 * lookup and scans `cost_events` only for the last 30 minutes over
 * `idx_cost_agent_id(agent_id, ts)`.
 *
 * `billable_cost`/`billable_err` is a Neumaier (Kahan-Babuska) compensated
 * running sum, not a plain total: SQLite's own `SUM()` aggregate applies the
 * same compensation internally, so a naive `billable_cost + x` trigger update
 * drifts from `SUM()` by up to an ULP per step — enough to flip the cent a
 * value rounds to (caught by `cost-sync.test.ts`'s half-cent-boundary case).
 * `billable_err` carries the rounding term a plain `+`/`-` would lose; the
 * true total is always `billable_cost + billable_err`. `neumaierStep` builds
 * the paired SET expressions the triggers use.
 *
 * The backfill cannot seed `billable_err` as `0` from a grouped `SUM()`: a
 * single `SUM()` call returns the correctly-rounded total for the rows it
 * sees, but not the sub-ULP residual a continuing Neumaier accumulation would
 * need to stay exact once more rows arrive — `SUM()` only exposes the final
 * rounded value, not the compensation term it used internally to get there
 * (PAN-6484 CodeRabbit; confirmed with a standalone `node:sqlite` probe: for
 * costs `[1, 0.5, 0.255]` seeded before install and `0.2` added after, seeding
 * `billable_err = 0` rounds the lifetime total to `$1.95` instead of the
 * `$1.96` continuous trigger accumulation — and a fresh `SUM()` over all four
 * — would give). `readCostAgentRollupSnapshot` and `installCostAgentRollup`
 * instead fold every matching row in `id` order with the same JS mirror of
 * `neumaierStep` (`neumaierAdd`), so the backfilled state is bit-identical to
 * what continuous trigger accumulation would have produced, not merely
 * cent-accurate on its own.
 *
 * Mirrors `src/lib/overdeck/cost-session-rollup.ts` (PAN-6436), except that the
 * history aggregate is read outside the write lock (it takes several seconds
 * on 2M rows — longer than a grouped `SUM()`, since every row crosses the
 * SQLite/JS boundary individually): only loading it, adding rows newer than
 * its id watermark and creating the three `_v1` triggers run under
 * `BEGIN IMMEDIATE`. Called from `ensureRuntimeIndexesSync`; intentionally
 * excluded from `0000_overdeck_init.sql` and `OVERDECK_TABLE_COUNT`.
 */

import type { SqliteDatabase } from '../database/driver.js';

/** JS mirror of `neumaierStep`, for folding raw `cost_events` rows one at a time. */
function neumaierAdd(sum: number, err: number, x: number): { sum: number; err: number } {
  const t = sum + x;
  return Math.abs(sum) >= Math.abs(x)
    ? { sum: t, err: err + ((sum - t) + x) }
    : { sum: t, err: err + ((x - t) + sum) };
}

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
  \`billable_cost\` real NOT NULL DEFAULT 0,
  \`billable_err\` real NOT NULL DEFAULT 0
)`;

/**
 * One row per matching `cost_events` row (not aggregated), in `id` order —
 * the same order the AFTER INSERT trigger would have seen them — so folding
 * these with `neumaierAdd` reproduces continuous trigger accumulation exactly.
 * `SNAPSHOT_PER_ROW_SQL` reads outside the write lock (ids at or below the
 * watermark); `DELTA_PER_ROW_SQL` reads the rows newer than it, under the lock.
 */
const PER_ROW_BILLABLE_SQL = `SELECT agent_id,
       CASE WHEN source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(cost, 0) END AS billable
FROM cost_events
WHERE agent_id IS NOT NULL AND`;
const SNAPSHOT_PER_ROW_SQL = `${PER_ROW_BILLABLE_SQL} id <= ? ORDER BY id`;
const DELTA_PER_ROW_SQL = `${PER_ROW_BILLABLE_SQL} id > ? ORDER BY id`;

/** Per-agent fold state: `billable_cost + billable_err` is the compensated total so far. */
interface AgentFold {
  calls: number;
  sum: number;
  err: number;
}

/** Fold every row `sql` returns (in `id` order) into `folds`, continuing each agent's running state. */
function foldBillableRows(db: SqliteDatabase, folds: Map<string, AgentFold>, sql: string, watermarkId: number): void {
  for (const row of db.prepare(sql).iterate<{ agent_id: string; billable: number }>(watermarkId)) {
    const prev = folds.get(row.agent_id) ?? { calls: 0, sum: 0, err: 0 };
    const next = neumaierAdd(prev.sum, prev.err, row.billable);
    folds.set(row.agent_id, { calls: prev.calls + 1, sum: next.sum, err: next.err });
  }
}

/**
 * The paired SET-clause expressions for a Neumaier compensated add of `x` to
 * running sum `sum` with carried error `err`. Both expressions read the
 * pre-update values of `sum`/`err`, so they can be used together in one
 * UPDATE (or one ON CONFLICT DO UPDATE) statement. Pass a negated `x` to
 * subtract. `sum`/`err` are bare column references (the row being updated);
 * `x` is any SQL expression, including one referencing `excluded` or `NEW`.
 */
function neumaierStep(sum: string, err: string, x: string): { sum: string; err: string } {
  const t = `(${sum} + (${x}))`;
  return {
    sum: t,
    err: `${err} + (CASE WHEN ABS(${sum}) >= ABS(${x}) THEN ((${sum} - ${t}) + (${x})) ELSE (((${x}) - ${t}) + ${sum}) END)`,
  };
}

const BILLABLE_COST_EXPR = (prefix: string): string =>
  `CASE WHEN ${prefix}.source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(${prefix}.cost, 0) END`;

const aiAdd = neumaierStep('billable_cost', 'billable_err', 'excluded.billable_cost');
const auSub = neumaierStep('billable_cost', 'billable_err', `-(${BILLABLE_COST_EXPR('OLD')})`);
const auAdd = neumaierStep('billable_cost', 'billable_err', 'excluded.billable_cost');
const adSub = neumaierStep('billable_cost', 'billable_err', `-(${BILLABLE_COST_EXPR('OLD')})`);

const ROLLUP_TRIGGERS_SQL: Array<{ name: string; sql: string }> = [
  {
    name: 'cost_agent_rollup_ai_v1',
    sql: `CREATE TRIGGER \`cost_agent_rollup_ai_v1\` AFTER INSERT ON \`cost_events\`
WHEN NEW.agent_id IS NOT NULL BEGIN
  INSERT INTO cost_agent_rollup (agent_id, calls, billable_cost, billable_err)
  VALUES (
    NEW.agent_id,
    1,
    ${BILLABLE_COST_EXPR('NEW')},
    0
  )
  ON CONFLICT(agent_id) DO UPDATE SET
    calls = calls + 1,
    billable_err = ${aiAdd.err},
    billable_cost = ${aiAdd.sum};
END`,
  },
  {
    name: 'cost_agent_rollup_au_v1',
    sql: `CREATE TRIGGER \`cost_agent_rollup_au_v1\`
AFTER UPDATE OF agent_id, source_file, cost
ON \`cost_events\` BEGIN
  UPDATE cost_agent_rollup SET
    calls = calls - 1,
    billable_err = ${auSub.err},
    billable_cost = ${auSub.sum}
  WHERE OLD.agent_id IS NOT NULL AND agent_id = OLD.agent_id;
  DELETE FROM cost_agent_rollup
  WHERE OLD.agent_id IS NOT NULL AND agent_id = OLD.agent_id AND calls <= 0;
  INSERT INTO cost_agent_rollup (agent_id, calls, billable_cost, billable_err)
  SELECT
    NEW.agent_id,
    1,
    ${BILLABLE_COST_EXPR('NEW')},
    0
  WHERE NEW.agent_id IS NOT NULL
  ON CONFLICT(agent_id) DO UPDATE SET
    calls = calls + 1,
    billable_err = ${auAdd.err},
    billable_cost = ${auAdd.sum};
END`,
  },
  {
    name: 'cost_agent_rollup_ad_v1',
    sql: `CREATE TRIGGER \`cost_agent_rollup_ad_v1\` AFTER DELETE ON \`cost_events\`
WHEN OLD.agent_id IS NOT NULL BEGIN
  UPDATE cost_agent_rollup SET
    calls = calls - 1,
    billable_err = ${adSub.err},
    billable_cost = ${adSub.sum}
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
  /** Per-agent fold of every row at or below the watermark, in id order. */
  folds: Map<string, AgentFold>;
}

/**
 * PAN-6484: fold history in one read transaction, without the write lock.
 * Folding every row individually (rather than a grouped `SUM()`) is what lets
 * `installCostAgentRollup` continue the exact same compensated accumulation
 * for the rows newer than the watermark (see the module doc comment); it also
 * takes longer than a grouped `SUM()` on 2M+ rows, which is why it must not
 * run under `BEGIN IMMEDIATE`.
 */
export function readCostAgentRollupSnapshot(db: SqliteDatabase): CostAgentRollupSnapshot {
  db.exec('BEGIN'); // deferred: both reads see one WAL snapshot
  try {
    const watermarkId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM cost_events').get<{ id: number }>()?.id ?? 0;
    const folds = new Map<string, AgentFold>();
    foldBillableRows(db, folds, SNAPSHOT_PER_ROW_SQL, watermarkId);
    db.exec('COMMIT');
    return { watermarkId, folds };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Continue the snapshot's fold with every row newer than its watermark, then
 * write the result. Runs inside BEGIN IMMEDIATE; holds the lock for about 8k
 * row inserts plus the (normally small) delta fold. Correct because no code
 * updates `agent_id`, `source_file` or `cost` of an existing `cost_events`
 * row or deletes one (only `issue_id` is updated, by
 * `reclassifyUnknownCostEvents`); a change to that rule needs a `_v2` install.
 */
export function installCostAgentRollup(db: SqliteDatabase, snapshot: CostAgentRollupSnapshot): void {
  for (const trigger of ROLLUP_TRIGGERS_SQL) db.exec(`DROP TRIGGER IF EXISTS \`${trigger.name}\``);
  db.exec(`DROP TABLE IF EXISTS \`${COST_AGENT_ROLLUP_TABLE}\``);
  db.exec(CREATE_TABLE_SQL);
  foldBillableRows(db, snapshot.folds, DELTA_PER_ROW_SQL, snapshot.watermarkId);
  const insert = db.prepare('INSERT INTO cost_agent_rollup (agent_id, calls, billable_cost, billable_err) VALUES (?, ?, ?, ?)');
  for (const [agentId, fold] of snapshot.folds) insert.run(agentId, fold.calls, fold.sum, fold.err);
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
