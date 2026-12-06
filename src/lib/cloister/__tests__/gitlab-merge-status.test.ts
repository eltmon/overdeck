import { describe, expect, it } from 'vitest';

import {
  gitLabMergeable,
  gitLabMergeStatusKind,
  gitLabStatusBlocksMerge,
  undecidedMergeabilityReason,
  type GitLabMergeStatusKind,
} from '../gitlab-merge-status.js';

describe('gitLabMergeStatusKind / gitLabMergeable (PAN-5825)', () => {
  it.each<[string, GitLabMergeStatusKind, boolean | null]>([
    ['mergeable', 'clean', true],
    ['not_approved', 'blocked', null],
    ['ci_must_pass', 'blocked', null],
    ['ci_still_running', 'blocked', null],
    ['commits_status', 'blocked', null],
    ['conflict', 'conflict', false],
    ['discussions_not_resolved', 'blocked', null],
    ['draft_status', 'blocked', null],
    ['jira_association_missing', 'blocked', null],
    ['merge_request_blocked', 'blocked', null],
    ['merge_time', 'blocked', null],
    ['need_rebase', 'conflict', false],
    ['not_open', 'blocked', null],
    ['preparing', 'pending', null],
    ['requested_changes', 'blocked', null],
    ['security_policy_pipeline_check', 'blocked', null],
    ['security_policy_violations', 'blocked', null],
    ['status_checks_must_pass', 'blocked', null],
    ['unchecked', 'pending', null],
    ['locked_paths', 'blocked', null],
    ['locked_lfs_files', 'blocked', null],
    ['title_regex', 'blocked', null],
    ['approvals_syncing', 'pending', null],
    ['checking', 'pending', null],
  ])('%s -> kind %s, mergeable %s', (status, kind, mergeable) => {
    expect(gitLabMergeStatusKind(status)).toBe(kind);
    expect(gitLabMergeable({ detailed_merge_status: status })).toBe(mergeable);
  });

  it('legacy merge_status only', () => {
    expect(gitLabMergeable({ merge_status: 'can_be_merged' })).toBe(true);
    expect(gitLabMergeable({ merge_status: 'cannot_be_merged' })).toBe(false);
    expect(gitLabMergeable({ merge_status: 'unchecked' })).toBe(null);
    expect(gitLabMergeable({ merge_status: 'checking' })).toBe(null);
    expect(gitLabMergeable({ merge_status: 'cannot_be_merged_recheck' })).toBe(null);
  });

  it('has_conflicts wins over a clean detailed status; false has_conflicts defers to status', () => {
    expect(gitLabMergeable({ has_conflicts: true, detailed_merge_status: 'mergeable' })).toBe(false);
    expect(gitLabMergeable({ has_conflicts: false, detailed_merge_status: 'unchecked' })).toBe(null);
  });

  it('unrecognised values never conflict and never become merge-ready', () => {
    for (const status of ['blocked_status', 'some_future_value']) {
      expect(gitLabMergeStatusKind(status)).toBe('unrecognized');
      expect(gitLabMergeable({ detailed_merge_status: status })).toBe(null);
      expect(gitLabStatusBlocksMerge(status)).toBe(true);
    }
  });

  it('missing or empty status is pending', () => {
    expect(gitLabMergeStatusKind(undefined)).toBe('pending');
    expect(gitLabMergeStatusKind(null)).toBe('pending');
    expect(gitLabMergeStatusKind('')).toBe('pending');
    expect(gitLabMergeable({})).toBe(null);
    expect(gitLabMergeable({ detailed_merge_status: '' })).toBe(null);
  });

  it('trims and lowercases before matching', () => {
    expect(gitLabMergeStatusKind('MERGEABLE')).toBe('clean');
    expect(gitLabMergeStatusKind(' Unchecked ')).toBe('pending');
  });

  it('undecidedMergeabilityReason names the GitLab blocker, else keeps the generic text', () => {
    expect(undecidedMergeabilityReason('gitlab', 'discussions_not_resolved')).toBe(
      'GitLab blocks the merge (state=discussions_not_resolved)',
    );
    expect(undecidedMergeabilityReason('gitlab', 'unchecked')).toBe(
      'the forge has not computed mergeability yet (state=unchecked)',
    );
    expect(undecidedMergeabilityReason('github', 'unknown')).toBe(
      'the forge has not computed mergeability yet (state=unknown)',
    );
    expect(undecidedMergeabilityReason('gitlab', null)).toBe('the forge has not computed mergeability yet');
  });
});
