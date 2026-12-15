/**
 * PAN-5786: the review dispatches and verdicts the server records, in
 * `overdeck.db` (`review_run_records`).
 *
 * PAN-5782 put each polyrepo approval's reviewed heads on the workspace
 * journal's `review.verdict` entry. A work agent can append to that journal,
 * and edit the review agent's `state.json` that stood in for a quick review's
 * missing `review.dispatched`, so both were evidence the agent could write.
 * The merge (`triggerMerge`) and the UAT batch promote now read only these
 * rows:
 *
 * - `dispatched`: written by `spawnReviewRoleForIssue` when a review run
 *   starts or resumes, in either mode, with the workspace snapshot the run id
 *   was derived from. A quick review writes this row and still journals no
 *   `review.dispatched`, so the recovery readers of that entry are unchanged.
 * - `verdict`: written by the dashboard route `pan admin specialists done`
 *   calls (`POST /api/review/:issueId/verdict-record`). The route takes only
 *   the run id and verdict; it reads the workspace heads itself and records
 *   them only when they hash to the run id of the newest dispatched run.
 * - `legacy-import`: written once, by the boot import of approvals made
 *   before this table existed (`review-records-legacy-import.ts`).
 *
 * Rows are appended, never updated; the autoincrement id orders them. Each row
 * is a fact recorded at the moment it happened (a run started, a verdict was
 * given at these heads), which nothing else can derive later.
 *
 * Boundary: the work agent runs as the same OS user, so it could still open
 * this database or call the route with the internal token. What it can no
 * longer do is put a line in its own workspace that the merge trusts, and the
 * route never records heads it did not read itself, against a run the server
 * did not dispatch.
 */
import { getOverdeckDatabase } from '../overdeck/infra.js';

export type ReviewRunRecordKind = 'dispatched' | 'verdict';
export type ReviewRunMode = 'full' | 'quick';
export type ReviewRecordVerdict = 'APPROVED' | 'CHANGES_REQUESTED';
export type ReviewRecordSource = 'review-dispatch' | 'verdict-route' | 'legacy-import';

export interface ReviewRunRecord {
  id: number;
  issueId: string;
  runId: string;
  kind: ReviewRunRecordKind;
  /** `dispatched` rows: the review mode. */
  mode: ReviewRunMode | null;
  /**
   * `dispatched`: the workspace snapshot the run id hashes. `verdict`: the
   * snapshot the server read when it recorded an approval, verbatim, so a
   * re-hash reproduces the run id's digest in the order the snapshot had.
   */
  anchor: string | null;
  verdict: ReviewRecordVerdict | null;
  /** An approval whose heads could not be proven: why. */
  unproven: string | null;
  source: ReviewRecordSource;
  recordedAt: number;
}

export type NewReviewRunRecord = Omit<ReviewRunRecord, 'id' | 'recordedAt' | 'mode' | 'anchor' | 'verdict' | 'unproven'>
  & Partial<Pick<ReviewRunRecord, 'mode' | 'anchor' | 'verdict' | 'unproven' | 'recordedAt'>>;

interface ReviewRunRecordRow {
  id: number;
  issue_id: string;
  run_id: string;
  kind: string;
  mode: string | null;
  anchor: string | null;
  verdict: string | null;
  unproven: string | null;
  source: string;
  recorded_at: number;
}

/** The marker row the one-time legacy import leaves; its issue id matches no issue. */
const LEGACY_IMPORT_MARKER = { issueId: '', runId: 'legacy-import-done' } as const;

function fromRow(row: ReviewRunRecordRow): ReviewRunRecord {
  return {
    id: row.id,
    issueId: row.issue_id,
    runId: row.run_id,
    kind: row.kind as ReviewRunRecordKind,
    mode: row.mode as ReviewRunMode | null,
    anchor: row.anchor,
    verdict: row.verdict as ReviewRecordVerdict | null,
    unproven: row.unproven,
    source: row.source as ReviewRecordSource,
    recordedAt: row.recorded_at,
  };
}

/** Append one row; returns it with its id. */
export function appendReviewRunRecord(record: NewReviewRunRecord): ReviewRunRecord {
  const recordedAt = record.recordedAt ?? Date.now();
  const result = getOverdeckDatabase().prepare(`
    INSERT INTO review_run_records (issue_id, run_id, kind, mode, anchor, verdict, unproven, source, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.issueId.toUpperCase(),
    record.runId,
    record.kind,
    record.mode ?? null,
    record.anchor ?? null,
    record.verdict ?? null,
    record.unproven ?? null,
    record.source,
    recordedAt,
  );
  return {
    id: Number(result.lastInsertRowid),
    issueId: record.issueId.toUpperCase(),
    runId: record.runId,
    kind: record.kind,
    mode: record.mode ?? null,
    anchor: record.anchor ?? null,
    verdict: record.verdict ?? null,
    unproven: record.unproven ?? null,
    source: record.source,
    recordedAt,
  };
}

/**
 * Append `records` (all for `issueId`) in one transaction, only while the
 * issue has no dispatch or verdict row. Returns false, appending nothing, when
 * it already has one. The check and the inserts are one SQLite transaction, so
 * another process's dispatch is either seen, lands after these rows, or makes
 * the transaction fail (and the caller logs it) rather than interleave.
 */
export function appendReviewRunRecordsIfNone(issueId: string, records: readonly NewReviewRunRecord[]): boolean {
  const db = getOverdeckDatabase();
  return db.transaction(() => {
    if (listReviewRunRecords(issueId).length > 0) return false;
    for (const record of records) appendReviewRunRecord(record);
    return true;
  })();
}

/** Every dispatch and verdict row of one issue, oldest first. */
export function listReviewRunRecords(issueId: string): ReviewRunRecord[] {
  const rows = getOverdeckDatabase().prepare(`
    SELECT id, issue_id, run_id, kind, mode, anchor, verdict, unproven, source, recorded_at
    FROM review_run_records
    WHERE issue_id = ? AND kind IN ('dispatched', 'verdict')
    ORDER BY id ASC
  `).all(issueId.toUpperCase()) as ReviewRunRecordRow[];
  return rows.map(fromRow);
}

const ISSUE_BATCH = 200;

/**
 * PAN-6519: every dispatch and verdict row of `issueIds`, oldest first, read
 * in one query per 200 issue ids (the delivery metrics read up to 500 issues).
 */
export function listReviewRunRecordsForIssues(issueIds: readonly string[]): ReviewRunRecord[] {
  const ids = [...new Set(issueIds.map((id) => id.toUpperCase()))];
  const records: ReviewRunRecord[] = [];
  for (let start = 0; start < ids.length; start += ISSUE_BATCH) {
    const batch = ids.slice(start, start + ISSUE_BATCH);
    const rows = getOverdeckDatabase().prepare(`
      SELECT id, issue_id, run_id, kind, mode, anchor, verdict, unproven, source, recorded_at
      FROM review_run_records
      WHERE issue_id IN (${batch.map(() => '?').join(', ')}) AND kind IN ('dispatched', 'verdict')
      ORDER BY id ASC
    `).all(...batch) as ReviewRunRecordRow[];
    records.push(...rows.map(fromRow));
  }
  return records.sort((a, b) => a.id - b.id);
}

/**
 * PAN-6519: per issue, the oldest and newest dispatch or verdict row recorded
 * in `[startMs, endMs]`. Legacy-import rows carry the import time, not review
 * activity, so they are left out.
 */
export function reviewActivityBetween(startMs: number, endMs: number): Array<{ issueId: string; firstAt: number; lastAt: number }> {
  const rows = getOverdeckDatabase().prepare(`
    SELECT issue_id AS issueId, MIN(recorded_at) AS firstAt, MAX(recorded_at) AS lastAt
    FROM review_run_records
    WHERE recorded_at >= ? AND recorded_at <= ? AND kind IN ('dispatched', 'verdict') AND source != 'legacy-import' AND issue_id != ''
    GROUP BY issue_id
  `).all(startMs, endMs) as Array<{ issueId: string; firstAt: number; lastAt: number }>;
  return rows.map((row) => ({ issueId: String(row.issueId), firstAt: Number(row.firstAt), lastAt: Number(row.lastAt) }));
}

/** The newest `dispatched` row and its index in `records`, or null. */
export function newestDispatch(records: readonly ReviewRunRecord[]): { record: ReviewRunRecord; index: number } | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index].kind === 'dispatched') return { record: records[index], index };
  }
  return null;
}

/** The newest verdict recorded for `runId` after the row at `afterIndex`, or null. */
export function newestVerdictFor(records: readonly ReviewRunRecord[], runId: string, afterIndex: number): ReviewRunRecord | null {
  for (let index = records.length - 1; index > afterIndex; index -= 1) {
    if (records[index].kind === 'verdict' && records[index].runId === runId) return records[index];
  }
  return null;
}

/** True once the boot import of pre-PAN-5786 approvals has finished on this database. */
export function legacyReviewImportDone(): boolean {
  return getOverdeckDatabase().prepare(
    'SELECT 1 FROM review_run_records WHERE issue_id = ? AND run_id = ? AND kind = ? LIMIT 1',
  ).get(LEGACY_IMPORT_MARKER.issueId, LEGACY_IMPORT_MARKER.runId, 'legacy-import') !== undefined;
}

/** Record that the boot import finished; it never runs again on this database. */
export function markLegacyReviewImportDone(): void {
  getOverdeckDatabase().prepare(`
    INSERT INTO review_run_records (issue_id, run_id, kind, source, recorded_at)
    VALUES (?, ?, 'legacy-import', 'legacy-import', ?)
  `).run(LEGACY_IMPORT_MARKER.issueId, LEGACY_IMPORT_MARKER.runId, Date.now());
}
