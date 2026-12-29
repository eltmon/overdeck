/**
 * PAN-8021: what the server records about an issue of a project that stays on
 * this computer (`push_policy: never`), in `overdeck.db`
 * (`local_pipeline_records`).
 *
 * Such an issue has no pull request, so nothing outside this computer says that
 * its review was requested, its checks passed, or its change was merged. The
 * verdict and the reviewed commit are in `review_run_records`; these rows hold
 * the rest:
 *
 * - `requested`: the review door accepted a request at this commit;
 * - `verified`: a verification that started on this commit passed, and the
 *   branch still stood there (`verifyStaysLocal`);
 * - `merged`: this commit is in the local target branch, as `merge_commit`.
 *
 * The workspace journal and `verification-latest.json` say the same things for
 * display, but the work agent can write both, so neither decides here.
 *
 * Rows are appended, never updated; the autoincrement id orders them.
 */
import { getOverdeckDatabase } from '../overdeck/infra.js';

export type LocalPipelineRecordKind = 'requested' | 'verified' | 'merged';

export interface LocalPipelineRecord {
  id: number;
  issueId: string;
  kind: LocalPipelineRecordKind;
  /** The full SHA of the branch's commit. */
  head: string;
  targetBranch: string;
  /** `merged` rows only; null when the target already held `head`. */
  mergeCommit: string | null;
  recordedAt: number;
}

export type NewLocalPipelineRecord = Omit<LocalPipelineRecord, 'id' | 'mergeCommit' | 'recordedAt'>
  & Partial<Pick<LocalPipelineRecord, 'mergeCommit' | 'recordedAt'>>;

interface LocalPipelineRecordRow {
  id: number;
  issue_id: string;
  kind: string;
  head: string;
  target_branch: string;
  merge_commit: string | null;
  recorded_at: number;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Append one row. A `head` that is not a full SHA is refused: every reader compares whole commits. */
export function appendLocalPipelineRecord(record: NewLocalPipelineRecord): void {
  const head = record.head.toLowerCase();
  if (!FULL_SHA.test(head)) throw new Error(`"${record.head}" is not a full commit SHA`);
  getOverdeckDatabase().prepare(`
    INSERT INTO local_pipeline_records (issue_id, kind, head, target_branch, merge_commit, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(record.issueId.toUpperCase(), record.kind, head, record.targetBranch, record.mergeCommit ?? null, record.recordedAt ?? Date.now());
}

/** Every row of one issue, oldest first. */
export function listLocalPipelineRecords(issueId: string): LocalPipelineRecord[] {
  const rows = getOverdeckDatabase().prepare(`
    SELECT id, issue_id, kind, head, target_branch, merge_commit, recorded_at
    FROM local_pipeline_records
    WHERE issue_id = ?
    ORDER BY id ASC
  `).all(issueId.toUpperCase()) as LocalPipelineRecordRow[];
  return rows.map((row) => ({
    id: row.id,
    issueId: row.issue_id,
    kind: row.kind as LocalPipelineRecordKind,
    head: row.head,
    targetBranch: row.target_branch,
    mergeCommit: row.merge_commit,
    recordedAt: row.recorded_at,
  }));
}

/** Every issue with a `merged` row. */
export function listLocallyMergedIssues(): string[] {
  const rows = getOverdeckDatabase().prepare("SELECT DISTINCT issue_id FROM local_pipeline_records WHERE kind = 'merged'").all() as Array<{ issue_id: string }>;
  return rows.map((row) => row.issue_id);
}

/** The newest `merged` row, or null. */
export function newestLocalMerge(records: readonly LocalPipelineRecord[]): LocalPipelineRecord | null {
  return records.findLast((record) => record.kind === 'merged') ?? null;
}
