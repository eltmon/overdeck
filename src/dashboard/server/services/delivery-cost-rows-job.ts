/**
 * PAN-6519: the delivery metrics' cost read, run on the dashboard database
 * worker's `read` lane (`runDashboardDbJob('listDeliveryCostRows', …)`).
 *
 * The query is bounded by `ts` (index `cost_ts_idx`) and by the project's issue
 * prefixes, then grouped by issue and account key. A 90-day window scans
 * hundreds of thousands of rows (about 350 ms warm, seconds cold), so it never
 * runs on the dashboard's main thread. The caller post-filters the issue ids
 * with `resolveProjectFromIssueSync`; the stored `cost` column is the basis,
 * the same as `pan cost issue` (D-6).
 */
import type { SqliteDatabase } from '../../../lib/database/driver.js';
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

/** Window cost per upper-case issue id and account key. */
export function listDeliveryCostRowsJob(query: DeliveryCostRowsQuery, db: SqliteDatabase = getOverdeckDatabase()): DeliveryCostRow[] {
  // Each prefix matches `PREFIX-123` and the Rally form `PREFIX123`, which cost events keep
  // as written (F29698); the caller's resolveProjectFromIssueSync drops other projects' ids.
  const prefixClause = query.prefixes.length > 0
    ? ` AND (${query.prefixes.map(() => '(UPPER(issue_id) LIKE ? OR UPPER(issue_id) GLOB ?)').join(' OR ')})`
    : ' AND issue_id IS NOT NULL';
  const rows = db.prepare(
    'SELECT UPPER(issue_id) AS issueId, account_key AS accountKey, SUM(cost) AS cost, '
    + 'SUM(CASE WHEN COALESCE(cost, 0) = 0 THEN 1 ELSE 0 END) AS unpriced, MIN(ts) AS firstTs, MAX(ts) AS lastTs '
    + `FROM cost_events WHERE ts >= ? AND ts <= ?${prefixClause} GROUP BY UPPER(issue_id), account_key`,
  ).all<DeliveryCostRow>(
    query.startMs,
    query.endMs,
    ...query.prefixes.flatMap((prefix) => [`${prefix.toUpperCase()}-%`, `${globLiteral(prefix.toUpperCase())}[0-9]*`]),
  );
  return rows.map((row) => ({
    issueId: String(row.issueId),
    accountKey: row.accountKey === null ? null : String(row.accountKey),
    cost: Number(row.cost ?? 0),
    unpriced: Number(row.unpriced ?? 0),
    firstTs: Number(row.firstTs),
    lastTs: Number(row.lastTs),
  }));
}
