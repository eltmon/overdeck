/**
 * Trigger-maintained per-session cost rollup (PAN-6436).
 *
 * `cost_session_rollup` holds one row per non-null `session_id` of `cost_events`,
 * with the call count and summed cost and tokens. `getConversationLedgerCosts`
 * joins these few thousand rows against `conversation_files` and `conversations`
 * instead of aggregating 2M+ `cost_events` rows on every 15 s poll.
 *
 * Mirrors `src/lib/overdeck/cost-issue-rollup.ts` (PAN-4724): SQLite triggers on
 * `cost_events` keep it current for every writer (including the prebuilt hook
 * bundle in another process); it is installed once atomically with its backfill
 * and triggers under `BEGIN IMMEDIATE`, called from `ensureRuntimeIndexesSync`,
 * and intentionally excluded from `0000_overdeck_init.sql` and `OVERDECK_TABLE_COUNT`.
 *
 * Rows with a NULL `session_id` are omitted: the ledger joins on
 * `conversation_files.locator`, which is NOT NULL, so they can never match. That
 * lets `session_id` be the primary key and the triggers upsert on it.
 *
 * Every trigger name carries `_v1`. A change to the grain or the aggregated
 * columns ships `_v2` names; its install drops the `_v1` objects and rebuilds
 * the table in the same transaction.
 */

import type { SqliteDatabase } from '../database/driver.js';

export const COST_SESSION_ROLLUP_TABLE = 'cost_session_rollup';

/** Every object the v1 install creates; the install is complete only when all exist. */
export const COST_SESSION_ROLLUP_V1_OBJECTS = [
  'cost_session_rollup',
  'cost_session_rollup_ai_v1',
  'cost_session_rollup_au_v1',
  'cost_session_rollup_ad_v1',
] as const;

/** The per-session aggregate over `cost_events`; backfill source and test oracle. */
export const COST_SESSION_ROLLUP_GRAIN_SELECT_SQL = `SELECT session_id,
       COUNT(*) AS calls,
       COALESCE(SUM(cost), 0) AS cost,
       COALESCE(SUM(input + output + cache_read + cache_write), 0) AS tokens
FROM cost_events
WHERE session_id IS NOT NULL
GROUP BY session_id`;

const CREATE_TABLE_SQL = `CREATE TABLE \`cost_session_rollup\` (
  \`session_id\` text PRIMARY KEY NOT NULL,
  \`calls\` integer NOT NULL DEFAULT 0,
  \`cost\` real NOT NULL DEFAULT 0,
  \`tokens\` integer NOT NULL DEFAULT 0
)`;

const BACKFILL_SQL = `INSERT INTO cost_session_rollup (session_id, calls, cost, tokens)
${COST_SESSION_ROLLUP_GRAIN_SELECT_SQL}`;

/** Trigger names and DDL, in install order. */
const ROLLUP_TRIGGERS_SQL: Array<{ name: string; sql: string }> = [
  {
    name: 'cost_session_rollup_ai_v1',
    sql: `CREATE TRIGGER \`cost_session_rollup_ai_v1\` AFTER INSERT ON \`cost_events\`
WHEN NEW.session_id IS NOT NULL BEGIN
  INSERT INTO cost_session_rollup (session_id, calls, cost, tokens)
  VALUES (
    NEW.session_id,
    1,
    COALESCE(NEW.cost, 0),
    COALESCE(NEW.input + NEW.output + NEW.cache_read + NEW.cache_write, 0)
  )
  ON CONFLICT(session_id) DO UPDATE SET
    calls = calls + 1,
    cost = cost + excluded.cost,
    tokens = tokens + excluded.tokens;
END`,
  },
  {
    // Moves a row's contribution from its OLD session to its NEW session; an
    // emptied session row is deleted.
    name: 'cost_session_rollup_au_v1',
    sql: `CREATE TRIGGER \`cost_session_rollup_au_v1\`
AFTER UPDATE OF session_id, cost, input, output, cache_read, cache_write
ON \`cost_events\` BEGIN
  UPDATE cost_session_rollup SET
    calls = calls - 1,
    cost = cost - COALESCE(OLD.cost, 0),
    tokens = tokens - COALESCE(OLD.input + OLD.output + OLD.cache_read + OLD.cache_write, 0)
  WHERE OLD.session_id IS NOT NULL AND session_id = OLD.session_id;
  DELETE FROM cost_session_rollup
  WHERE OLD.session_id IS NOT NULL AND session_id = OLD.session_id AND calls <= 0;
  INSERT INTO cost_session_rollup (session_id, calls, cost, tokens)
  SELECT
    NEW.session_id,
    1,
    COALESCE(NEW.cost, 0),
    COALESCE(NEW.input + NEW.output + NEW.cache_read + NEW.cache_write, 0)
  WHERE NEW.session_id IS NOT NULL
  ON CONFLICT(session_id) DO UPDATE SET
    calls = calls + 1,
    cost = cost + excluded.cost,
    tokens = tokens + excluded.tokens;
END`,
  },
  {
    name: 'cost_session_rollup_ad_v1',
    sql: `CREATE TRIGGER \`cost_session_rollup_ad_v1\` AFTER DELETE ON \`cost_events\`
WHEN OLD.session_id IS NOT NULL BEGIN
  UPDATE cost_session_rollup SET
    calls = calls - 1,
    cost = cost - COALESCE(OLD.cost, 0),
    tokens = tokens - COALESCE(OLD.input + OLD.output + OLD.cache_read + OLD.cache_write, 0)
  WHERE session_id = OLD.session_id;
  DELETE FROM cost_session_rollup
  WHERE session_id = OLD.session_id AND calls <= 0;
END`,
  },
];

type InstallState = 'no-cost-events' | 'installed' | 'missing';

/** One `sqlite_master` read: is `cost_events` there, and does every v1 object exist? */
function installState(db: SqliteDatabase): InstallState {
  const names = ['cost_events', ...COST_SESSION_ROLLUP_V1_OBJECTS];
  const found = new Set(
    db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${names.map(() => '?').join(', ')})`)
      .all<{ name: string }>(...names)
      .map((row) => row.name),
  );
  if (!found.has('cost_events')) return 'no-cost-events';
  return COST_SESSION_ROLLUP_V1_OBJECTS.every((name) => found.has(name)) ? 'installed' : 'missing';
}

/** Drop any partial v1 objects, then create, backfill, and arm the triggers. */
function installInTransaction(db: SqliteDatabase): void {
  for (const trigger of ROLLUP_TRIGGERS_SQL) db.exec(`DROP TRIGGER IF EXISTS \`${trigger.name}\``);
  db.exec(`DROP TABLE IF EXISTS \`${COST_SESSION_ROLLUP_TABLE}\``);
  db.exec(CREATE_TABLE_SQL);
  db.exec(BACKFILL_SQL);
  for (const trigger of ROLLUP_TRIGGERS_SQL) db.exec(trigger.sql);
}

/**
 * Install the per-session rollup once. Returns true when it is installed, false
 * when `cost_events` is absent (silently) or the install failed (logged, e.g. a
 * read-only database). An already-installed rollup costs one `sqlite_master`
 * read and no write lock.
 */
export function ensureCostSessionRollup(db: SqliteDatabase): boolean {
  const state = installState(db);
  if (state === 'no-cost-events') return false;
  if (state === 'installed') return true;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have finished the install while we waited for the lock.
      if (installState(db) === 'missing') installInTransaction(db);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return true;
  } catch (error) {
    console.error(`[cost-session-rollup] install failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
