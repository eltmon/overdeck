/**
 * PAN-6908: when an open GitLab MR is read again, and which part of it.
 *
 * The listing row says most of what can change: the head, the merge status
 * and, through `updated_at`, an approval. It does not show a pipeline result,
 * and GitLab drops an `updated_at` change within a minute of the last one.
 * So a changed row is read at once, its approvals once more after it settled,
 * a running pipeline every minute, and everything else by a slow safety read.
 *
 * Pure: no I/O, no state, and the caller passes the time. The order of the
 * rules in `readNeed` matters: the safety read comes before the red-pipeline
 * rule, or the approvals of a red MR would never be read again.
 */
import { gitLabMergeable, gitLabMergeStatusKind } from '../cloister/gitlab-merge-status.js';
import type { PrFacts } from '../cloister/pr-facts.js';
import type { GlabMrRow } from './gitlab-mr-rows.js';

export const SAFETY_READ_MS = 15 * 60_000;
/** Older facts are never served; the MR counts as unread. */
export const MAX_SERVED_AGE_MS = 30 * 60_000;
/** GitLab drops an `updated_at` change within 60 s of the last one, so look at the approvals once more after that. */
export const SETTLE_AFTER_MS = 90_000;
export const RUNNING_RECHECK_MS = 60_000;
export const UNSETTLED_RECHECK_MS = 5 * 60_000;
/** How long after an update a head with no pipeline is expected to get one. */
export const NO_PIPELINE_GRACE_MS = 10 * 60_000;

export type MrReadParts = 'all' | 'view' | 'approvals';

/** 0 changed, 1 first read, 2 running pipeline or settle, 3 changed but cannot merge, 4 slow lane. */
export interface MrReadNeed {
  readonly parts: MrReadParts;
  readonly rank: 0 | 1 | 2 | 3 | 4;
  readonly dueAt: number;
  /** The kept facts are for another head or too old: never serve them. */
  readonly replaces: boolean;
}

export interface MrFactsState {
  /** The newest row known. */
  readonly row: GlabMrRow;
  readonly facts?: PrFacts;
  /** The row the facts were last read for. */
  readonly readRow?: GlabMrRow;
  readonly viewAt: number;
  readonly approvalsAt: number;
}

/** Only an open MR that is not a draft and does not conflict can move towards a merge. */
export function isPipelineMergeRequest(row: GlabMrRow): boolean {
  return row.draft !== true && gitLabMergeable(row) !== false;
}

/** GitLab has not computed the merge status. A row without any status field is not pending. */
export function mergeStatusPending(row: GlabMrRow): boolean {
  const status = row.detailed_merge_status ?? row.merge_status;
  return status !== undefined && gitLabMergeStatusKind(status) === 'pending';
}

/** GitLab requests one read costs. */
export const costOf = (parts: MrReadParts): number => (parts === 'all' ? 2 : 1);

/** The read this MR needs now, or null. */
export function readNeed(state: MrFactsState, now: number): MrReadNeed | null {
  const { row, facts, readRow, viewAt, approvalsAt } = state;
  const pipeline = isPipelineMergeRequest(row);
  const oldest = Math.min(viewAt, approvalsAt);
  if (!facts || !readRow || now - oldest >= MAX_SERVED_AGE_MS) return { parts: 'all', rank: pipeline ? 1 : 4, dueAt: 0, replaces: true };
  if (readRow.sha !== row.sha) return { parts: 'all', rank: pipeline ? 0 : 3, dueAt: 0, replaces: true };
  if (readRow.updated_at !== row.updated_at || (readRow.draft === true) !== (row.draft === true)) {
    return { parts: 'all', rank: pipeline ? 0 : 3, dueAt: 0, replaces: false };
  }
  // The detail read is what makes GitLab compute the status; the listing does not.
  if (mergeStatusPending(row) && !mergeStatusPending(readRow)) return { parts: 'view', rank: pipeline ? 0 : 3, dueAt: 0, replaces: false };
  const updatedAt = Date.parse(row.updated_at ?? '');
  const settleAt = updatedAt + SETTLE_AFTER_MS;
  if (now >= settleAt && approvalsAt < settleAt) return { parts: 'approvals', rank: pipeline ? 2 : 4, dueAt: settleAt, replaces: false };
  const running = facts.checks === 'pending' || (facts.checks === 'none' && now - updatedAt < NO_PIPELINE_GRACE_MS);
  if (pipeline && running && now - viewAt >= RUNNING_RECHECK_MS) return { parts: 'view', rank: 2, dueAt: viewAt + RUNNING_RECHECK_MS, replaces: false };
  if (now - oldest >= SAFETY_READ_MS) return { parts: 'all', rank: 4, dueAt: oldest + SAFETY_READ_MS, replaces: false };
  if (pipeline && (facts.checks === 'red' || mergeStatusPending(row)) && now - viewAt >= UNSETTLED_RECHECK_MS) {
    return { parts: 'view', rank: 4, dueAt: viewAt + UNSETTLED_RECHECK_MS, replaces: false };
  }
  return null;
}
