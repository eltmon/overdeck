/**
 * Trigger-maintained cost per issue, account and UTC day (PAN-7371).
 *
 * `cost_issue_day_rollup` holds one row per day, upper-case issue id and
 * account key of `cost_events`, for issue ids with a digit. Buckets such as
 * `CONVERSATIONS` and `UNKNOWN` are left out: no project owns them, and they
 * are the only ids `reclassifyUnknownCostEvents` changes. The delivery metrics
 * read whole days from it (`delivery-cost-rows-job.ts`) instead of grouping
 * hundreds of thousands of cost rows.
 *
 * Built like `cost-agent-rollup.ts`: history is grouped outside the write lock
 * up to an id watermark, then one `BEGIN IMMEDIATE` loads it, adds the newer
 * rows and creates the triggers. That is exact only while no code updates or
 * deletes an existing `cost_events` row of an issue id with a digit; a change
 * to that rule needs a `_v2` install.
 *
 * Unlike the older rollups it is not installed by `ensureRuntimeIndexesSync`,
 * which runs on every writable open, in hooks and on the main thread: the fill
 * reads millions of rows. The dashboard fills it on demand on the `long` lane
 * of its database worker (`ensureCostIssueDayRollup` in `dashboard-db-task.ts`).
 */
import type { SqliteDatabase } from '../database/driver.js';

export const COST_DAY_MS = 86_400_000;

/** Every object the v1 install creates; the install is complete only when all exist. */
export const COST_ISSUE_DAY_ROLLUP_V1_OBJECTS = [
  'cost_issue_day_rollup',
  'cost_issue_day_rollup_ai_v1',
  'cost_issue_day_rollup_au_v1',
  'cost_issue_day_rollup_ad_v1',
] as const;

const CREATE_TABLE_SQL = `CREATE TABLE cost_issue_day_rollup (
  day integer NOT NULL,
  issue_key text NOT NULL,
  account_key text NOT NULL,
  cost real NOT NULL,
  unpriced integer NOT NULL,
  first_ts integer NOT NULL,
  last_ts integer NOT NULL,
  PRIMARY KEY (day, issue_key, account_key)
) WITHOUT ROWID`;

/** Matches an issue id the rollup holds. */
export const ROLLED_UP_ISSUE_GLOB = "'*[0-9]*'";

/** The groups of the `cost_events` rows that satisfy `where`. A group without rows gives no row. */
function groupSelect(where: string): string {
  return `SELECT ts / ${COST_DAY_MS} AS day, UPPER(issue_id) AS issue_key, COALESCE(account_key, '') AS account_key,
       COALESCE(SUM(cost), 0) AS cost,
       SUM(CASE WHEN COALESCE(cost, 0) = 0 THEN 1 ELSE 0 END) AS unpriced,
       MIN(ts) AS first_ts, MAX(ts) AS last_ts
FROM cost_events
WHERE issue_id GLOB ${ROLLED_UP_ISSUE_GLOB}${where}
GROUP BY 1, 2, 3`;
}

/** The whole rollup, grouped from `cost_events`; the oracle of the tests. */
export const COST_ISSUE_DAY_ROLLUP_GROUP_SELECT_SQL = groupSelect('');

const COLUMNS = '(day, issue_key, account_key, cost, unpriced, first_ts, last_ts)';
const UPSERT_SQL = `ON CONFLICT(day, issue_key, account_key) DO UPDATE SET
    cost = cost + excluded.cost,
    unpriced = unpriced + excluded.unpriced,
    first_ts = MIN(first_ts, excluded.first_ts),
    last_ts = MAX(last_ts, excluded.last_ts)`;

const day = (row: 'OLD' | 'NEW') => `${row}.ts / ${COST_DAY_MS}`;
const account = (row: 'OLD' | 'NEW') => `COALESCE(${row}.account_key, '')`;
const rolledUp = (row: 'OLD' | 'NEW') => `${row}.issue_id GLOB ${ROLLED_UP_ISSUE_GLOB}`;

const removeGroup = (row: 'OLD' | 'NEW') => `DELETE FROM cost_issue_day_rollup
  WHERE day = ${day(row)} AND issue_key = UPPER(${row}.issue_id) AND account_key = ${account(row)};`;

/**
 * Group the rows of one group again. Always after `removeGroup`, as a plain
 * INSERT: SQLite applies the conflict rule of the statement that fired the
 * trigger (`OR IGNORE`) to an `INSERT OR REPLACE` here.
 */
const insertGroup = (row: 'OLD' | 'NEW', condition = '') => `INSERT INTO cost_issue_day_rollup ${COLUMNS}
  ${groupSelect(` AND ts >= (${day(row)}) * ${COST_DAY_MS} AND ts < (${day(row)} + 1) * ${COST_DAY_MS}
    AND UPPER(issue_id) = UPPER(${row}.issue_id) AND COALESCE(account_key, '') = ${account(row)}${condition}`)};`;

/** True when OLD and NEW are of different groups; `IS`, because either issue id can be NULL. */
const OTHER_GROUP = ` AND NOT (${day('OLD')} = ${day('NEW')}
      AND UPPER(OLD.issue_id) IS UPPER(NEW.issue_id) AND ${account('OLD')} = ${account('NEW')})`;

const ROLLUP_TRIGGERS: Array<{ name: string; sql: string }> = [
  {
    name: 'cost_issue_day_rollup_ai_v1',
    sql: `CREATE TRIGGER cost_issue_day_rollup_ai_v1 AFTER INSERT ON cost_events
WHEN ${rolledUp('NEW')} BEGIN
  INSERT INTO cost_issue_day_rollup ${COLUMNS}
  VALUES (${day('NEW')}, UPPER(NEW.issue_id), ${account('NEW')}, COALESCE(NEW.cost, 0),
    CASE WHEN COALESCE(NEW.cost, 0) = 0 THEN 1 ELSE 0 END, NEW.ts, NEW.ts)
  ${UPSERT_SQL};
END`,
  },
  {
    // The bucket sides select no rows: `groupSelect` keeps the digit rule.
    name: 'cost_issue_day_rollup_au_v1',
    sql: `CREATE TRIGGER cost_issue_day_rollup_au_v1 AFTER UPDATE OF ts, issue_id, account_key, cost ON cost_events
WHEN ${rolledUp('OLD')} OR ${rolledUp('NEW')} BEGIN
  ${removeGroup('OLD')}
  ${removeGroup('NEW')}
  ${insertGroup('OLD')}
  ${insertGroup('NEW', OTHER_GROUP)}
END`,
  },
  {
    name: 'cost_issue_day_rollup_ad_v1',
    sql: `CREATE TRIGGER cost_issue_day_rollup_ad_v1 AFTER DELETE ON cost_events
WHEN ${rolledUp('OLD')} BEGIN
  ${removeGroup('OLD')}
  ${insertGroup('OLD')}
END`,
  },
];

type InstallState = 'no-cost-events' | 'installed' | 'missing';

function installState(db: SqliteDatabase): InstallState {
  const names = ['cost_events', ...COST_ISSUE_DAY_ROLLUP_V1_OBJECTS];
  const found = new Set(
    db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${names.map(() => '?').join(', ')})`)
      .all<{ name: string }>(...names)
      .map((row) => row.name),
  );
  if (!found.has('cost_events')) return 'no-cost-events';
  return COST_ISSUE_DAY_ROLLUP_V1_OBJECTS.every((name) => found.has(name)) ? 'installed' : 'missing';
}

/** True when the rollup is filled and its triggers keep it. */
export function hasCostIssueDayRollup(db: SqliteDatabase): boolean {
  return installState(db) === 'installed';
}

interface GroupRow {
  day: number;
  issue_key: string;
  account_key: string;
  cost: number;
  unpriced: number;
  first_ts: number;
  last_ts: number;
}

export interface CostIssueDayRollupSnapshot {
  watermarkId: number;
  groups: GroupRow[];
}

/** Group every row up to the newest id in one read transaction, without the write lock. */
export function readCostIssueDayRollupSnapshot(db: SqliteDatabase): CostIssueDayRollupSnapshot {
  db.exec('BEGIN'); // deferred: both reads see one WAL snapshot
  try {
    const watermarkId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM cost_events').get<{ id: number }>()?.id ?? 0;
    const groups = db.prepare(groupSelect(' AND id <= ?')).all<GroupRow>(watermarkId);
    db.exec('COMMIT');
    return { watermarkId, groups };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Load the snapshot, add the rows newer than its watermark and create the triggers. Runs inside BEGIN IMMEDIATE. */
export function installCostIssueDayRollup(db: SqliteDatabase, snapshot: CostIssueDayRollupSnapshot): void {
  for (const trigger of ROLLUP_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  db.exec('DROP TABLE IF EXISTS cost_issue_day_rollup');
  db.exec(CREATE_TABLE_SQL);
  const add = db.prepare(`INSERT INTO cost_issue_day_rollup ${COLUMNS} VALUES (?, ?, ?, ?, ?, ?, ?) ${UPSERT_SQL}`);
  const newer = db.prepare(groupSelect(' AND id > ?')).all<GroupRow>(snapshot.watermarkId);
  for (const row of [...snapshot.groups, ...newer]) {
    add.run(row.day, row.issue_key, row.account_key, row.cost, row.unpriced, row.first_ts, row.last_ts);
  }
  for (const trigger of ROLLUP_TRIGGERS) db.exec(trigger.sql);
}

/**
 * Fill the rollup once. Returns true when it is installed, false when
 * `cost_events` is absent (silently) or the fill failed (logged). Never throws.
 */
export function ensureCostIssueDayRollup(db: SqliteDatabase): boolean {
  try {
    const state = installState(db);
    if (state !== 'missing') return state === 'installed';
    const snapshot = readCostIssueDayRollupSnapshot(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have finished the install while we read.
      if (installState(db) === 'missing') installCostIssueDayRollup(db, snapshot);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return true;
  } catch (error) {
    console.error(`[cost-issue-day-rollup] install failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
