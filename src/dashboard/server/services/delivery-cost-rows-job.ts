/**
 * PAN-6519: the delivery metrics' cost read, run on the dashboard database
 * worker's `read` lane (`runDashboardDbJob('listDeliveryCostRows', …)`).
 *
 * The cost per upper-case issue id and account key inside the window, for the
 * project's issue prefixes. PAN-7371: the days the window starts and ends in are
 * read from `cost_events` (index `cost_ts_idx`), so both ends stay exact to the
 * millisecond, and the whole days between them from `cost_issue_day_rollup`.
 * Until that table is filled, all of it is read from `cost_events`: hundreds of thousands
 * of rows, seconds when the pages are cold. The caller post-filters the issue
 * ids with `resolveProjectFromIssueSync`; the stored `cost` column is the
 * basis, the same as `pan cost issue` (D-6).
 */
import type { SqliteDatabase } from '../../../lib/database/driver.js';
import { COST_DAY_MS, ROLLED_UP_ISSUE_GLOB, hasCostIssueDayRollup } from '../../../lib/overdeck/cost-issue-day-rollup.js';
import { getOverdeckDatabase } from '../../../lib/overdeck/infra.js';

export interface DeliveryCostRowsQuery {
  /** Issue prefixes, upper-case. Empty: no prefix bound (the caller post-filters). */
  prefixes: readonly string[];
  startMs: number;
  endMs: number;
}

export interface DeliveryCostRow {
  issueId: string;
  accountKey: string | null;
  cost: number;
  unpriced: number;
  firstTs: number;
  lastTs: number;
}

/** A prefix as a GLOB literal: `*`, `?` and `[` match themselves. */
function globLiteral(value: string): string {
  return value.replace(/[*?[]/g, (char) => `[${char}]`);
}

/** Bounds the upper-case issue id `column` to the prefixes. */
function prefixClause(prefixes: readonly string[], column: string): string {
  // Each prefix matches `PREFIX-123` and the Rally form `PREFIX123`, which cost events keep
  // as written (F29698); the caller's resolveProjectFromIssueSync drops other projects' ids.
  return prefixes.length > 0
    ? ` AND (${prefixes.map(() => `(${column} LIKE ? OR ${column} GLOB ?)`).join(' OR ')})`
    : ` AND ${column} IS NOT NULL`;
}

/**
 * The groups read from `cost_events`; takes a start, an end and the prefix values. Issue ids without
 * a digit are left out, as in the rollup, so the rows are the same with and without it.
 */
function rawRowsSql(prefixes: readonly string[]): string {
  return 'SELECT UPPER(issue_id) AS issueId, account_key AS accountKey, SUM(cost) AS cost, '
    + 'SUM(CASE WHEN COALESCE(cost, 0) = 0 THEN 1 ELSE 0 END) AS unpriced, MIN(ts) AS firstTs, MAX(ts) AS lastTs '
    + `FROM cost_events WHERE ts >= ? AND ts <= ? AND issue_id GLOB ${ROLLED_UP_ISSUE_GLOB}${prefixClause(prefixes, 'UPPER(issue_id)')} GROUP BY UPPER(issue_id), account_key`;
}

/**
 * The same groups with the whole days between the window's first and last day
 * from the rollup; takes the raw part's values once for each of those two days,
 * then the first and last day and the prefix values again.
 */
function rollupRowsSql(prefixes: readonly string[]): string {
  const rawPart = `SELECT issueId, NULLIF(accountKey, '') AS accountKey, cost, unpriced, firstTs, lastTs FROM (${rawRowsSql(prefixes)})`;
  return 'SELECT issueId, accountKey, SUM(cost) AS cost, SUM(unpriced) AS unpriced, MIN(firstTs) AS firstTs, MAX(lastTs) AS lastTs FROM ('
    + `${rawPart} UNION ALL ${rawPart} `
    + "UNION ALL SELECT issue_key, NULLIF(account_key, ''), cost, unpriced, first_ts, last_ts "
    + `FROM cost_issue_day_rollup WHERE day > ? AND day < ?${prefixClause(prefixes, 'issue_key')}`
    + ') GROUP BY issueId, accountKey';
}

/** Window cost per upper-case issue id and account key. */
export function listDeliveryCostRowsJob(query: DeliveryCostRowsQuery, db: SqliteDatabase = getOverdeckDatabase()): DeliveryCostRow[] {
  const { prefixes, startMs, endMs } = query;
  const prefixValues = prefixes.flatMap((prefix) => [`${prefix.toUpperCase()}-%`, `${globLiteral(prefix.toUpperCase())}[0-9]*`]);
  const firstDay = Math.floor(startMs / COST_DAY_MS);
  const lastDay = Math.floor(endMs / COST_DAY_MS);
  const rows = hasCostIssueDayRollup(db)
    ? db.prepare(rollupRowsSql(prefixes)).all<DeliveryCostRow>(
      startMs, Math.min(endMs, (firstDay + 1) * COST_DAY_MS - 1), ...prefixValues,
      // Empty for a window inside one day, so that nothing counts twice.
      Math.max(lastDay, firstDay + 1) * COST_DAY_MS, endMs, ...prefixValues,
      firstDay, lastDay, ...prefixValues,
    )
    : db.prepare(rawRowsSql(prefixes)).all<DeliveryCostRow>(startMs, endMs, ...prefixValues);
  return rows.map((row) => ({
    issueId: String(row.issueId),
    accountKey: row.accountKey === null ? null : String(row.accountKey),
    cost: Number(row.cost ?? 0),
    unpriced: Number(row.unpriced ?? 0),
    firstTs: Number(row.firstTs),
    lastTs: Number(row.lastTs),
  }));
}
