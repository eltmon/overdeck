/**
 * PAN-5825: one reading of GitLab's merge status for every mapper.
 *
 * `mergeable` means "the branch does not conflict and nothing GitLab-side
 * other than approval blocks it". `false` is a real conflict only; every
 * caller reads `mergeable === false` as one and sends a conflict repair.
 * Statuses GitLab has not computed yet, non-conflict blockers and values this
 * table does not know are `null`: never a conflict, never merge-ready.
 */
export type GitLabMergeStatusKind = 'clean' | 'conflict' | 'pending' | 'blocked' | 'unrecognized';

const CLEAN = new Set(['mergeable', 'can_be_merged']);
const CONFLICT = new Set(['conflict', 'need_rebase', 'cannot_be_merged']);
const PENDING = new Set(['unchecked', 'checking', 'preparing', 'approvals_syncing', 'cannot_be_merged_recheck']);
const BLOCKED = new Set([
  'not_approved', 'ci_must_pass', 'ci_still_running', 'commits_status', 'discussions_not_resolved', 'draft_status',
  'jira_association_missing', 'merge_request_blocked', 'merge_time', 'not_open', 'requested_changes',
  'security_policy_pipeline_check', 'security_policy_violations', 'status_checks_must_pass',
  'locked_paths', 'locked_lfs_files', 'title_regex',
]);

/** Classify one `detailed_merge_status` or legacy `merge_status` value. Missing or empty is `pending`. */
export function gitLabMergeStatusKind(status: string | null | undefined): GitLabMergeStatusKind {
  const value = (status ?? '').trim().toLowerCase();
  if (!value || PENDING.has(value)) return 'pending';
  if (CLEAN.has(value)) return 'clean';
  if (CONFLICT.has(value)) return 'conflict';
  if (BLOCKED.has(value)) return 'blocked';
  return 'unrecognized';
}

export interface GitLabMergeStatusFields {
  has_conflicts?: boolean;
  detailed_merge_status?: string;
  merge_status?: string;
}

/** `true` clean, `false` a real conflict, `null` anything else (PAN-5825). */
export function gitLabMergeable(fields: GitLabMergeStatusFields): boolean | null {
  if (fields.has_conflicts === true) return false;
  const kind = gitLabMergeStatusKind(fields.detailed_merge_status ?? fields.merge_status);
  return kind === 'clean' ? true : kind === 'conflict' ? false : null;
}

/** Whether a GitLab status names something other than a conflict that blocks the merge. */
export function gitLabStatusBlocksMerge(status: string | null | undefined): boolean {
  const kind = gitLabMergeStatusKind(status);
  return kind === 'blocked' || kind === 'unrecognized';
}

/** Why a PR whose `mergeable` is `null` cannot merge yet. */
export function undecidedMergeabilityReason(forge: string, state: string | null): string {
  if (forge === 'gitlab' && gitLabStatusBlocksMerge(state)) return `GitLab blocks the merge (state=${state})`;
  return `the forge has not computed mergeability yet${state ? ` (state=${state})` : ''}`;
}
