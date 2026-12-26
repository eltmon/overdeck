/**
 * PAN-5966: positive evidence that a UAT batch member left the batch, for the
 * reconciler's train-off pass (`departureEvidence`).
 *
 * With the merge train off nothing rebuilds a batch, so a batch is
 * invalidated only on evidence that its member really left: it merged
 * outside the batch (the reconciler checks merged ids itself), its PR/MR is
 * no longer open, changes were requested, or its branch head moved. A member
 * that is merely "not ready" right now — GitHub `mergeable` unknown after the
 * target moved, GitLab `checking` or `ci_still_running`, a CI rerun — answers
 * null here and keeps the batch.
 *
 * Reads the same cached open PR / MR listings the ready set reads. An
 * unreadable listing throws, which the reconciler treats as "no evidence".
 */
import type { UatGenerationMember } from '../../../lib/overdeck/merge-types.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { memberReposForProject } from '../../../lib/overdeck/ready-set.js';
import { readOpenRepoPullRequests, readOpenRepoPullRequestsNow, type GhPrRow } from '../../../lib/overdeck/pr-listing.js';
import { readRepoMergeRequests, type GlabMrRow } from '../../../lib/overdeck/gitlab-mr-listing.js';
import { forgeForProject } from './derived-issue-state.js';
import { excludedAsSpanning, spanningRefusal } from '../../../lib/workspace-manager/spanning-exclusion.js';

export interface DepartureRepo {
  repoKey: string;
  repoPath: string;
  forge: 'github' | 'gitlab';
}

export interface DepartureEvidenceDeps {
  readOpenPullRequests(repoPath: string): Promise<readonly GhPrRow[] | null>;
  readMergeRequests(repoPath: string): Promise<readonly GlabMrRow[] | null>;
}

/** What this process knows: enough to find a member that may have left. */
const knownListings: DepartureEvidenceDeps = {
  readOpenPullRequests: readOpenRepoPullRequests,
  readMergeRequests: readRepoMergeRequests,
};

/** Asked from GitHub now: what ends a batch, or lands one, needs this (PAN-7396). */
const defaultDeps: DepartureEvidenceDeps = {
  readOpenPullRequests: readOpenRepoPullRequestsNow,
  readMergeRequests: readRepoMergeRequests,
};

/**
 * The GitHub open listing reads at most this many rows (`OPEN_READ_FULL_LIMIT`
 * in pr-listing.ts). A listing that long may be truncated, so a PR missing
 * from it is not evidence that the PR closed. GitLab's listing pages fully.
 */
export const GITHUB_OPEN_LISTING_CAP = 100;

/** The open PR/MR for one branch, normalized: head SHA and whether changes were requested. */
export interface OpenReview { headSha: string | null; changesRequested: boolean }

/**
 * The open review, `null` when provably not open, or `'unknown'` when a truncated listing cannot say.
 * PAN-5995: also the resumed-promote check for each pending repo (`uat-promote-members.ts`).
 */
export async function openReviewFor(
  repo: DepartureRepo,
  branch: string,
  deps: DepartureEvidenceDeps = defaultDeps,
): Promise<OpenReview | null | 'unknown'> {
  if (repo.forge === 'gitlab') {
    const rows = await deps.readMergeRequests(repo.repoPath);
    if (rows === null) throw new Error(`the GitLab MR listing for ${repo.repoPath} could not be read`);
    const row = rows.find((r) => r.source_branch === branch && (r.state ?? '').toLowerCase() === 'opened');
    // PAN-5995: GitLab reports a reviewer's requested changes in the merge status.
    return row ? { headSha: row.sha ?? null, changesRequested: row.detailed_merge_status === 'requested_changes' } : null;
  }
  const rows = await deps.readOpenPullRequests(repo.repoPath);
  if (rows === null) throw new Error(`the GitHub PR listing for ${repo.repoPath} could not be read`);
  const row = rows.find((r) => r.headRefName === branch);
  if (row) return { headSha: row.headRefOid ?? null, changesRequested: row.reviewDecision === 'CHANGES_REQUESTED' };
  return rows.length >= GITHUB_OPEN_LISTING_CAP ? 'unknown' : null;
}

/** Full or abbreviated SHAs name the same commit when one is a prefix of the other. */
export function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * The evidence that `member` left its batch, or null when there is none.
 * Polyrepo members are judged per contributing repo; a member whose PRs/MRs
 * are all gone has left, one whose head moved in any repo has changed.
 */
export async function memberDepartureEvidence(
  member: UatGenerationMember,
  repos: readonly DepartureRepo[],
  deps: DepartureEvidenceDeps = defaultDeps,
): Promise<string | null> {
  const polyrepo = (member.repos?.length ?? 0) > 0;
  const byKey = new Map(repos.map((r) => [r.repoKey, r]));
  // A contribution in a repo no longer configured (or now read-only) cannot be
  // read, so "every review closed" can never be concluded for this member.
  const unresolved = (member.repos ?? []).filter((r) => !byKey.has(r.repoKey)).length;
  const branches = polyrepo
    ? (member.repos ?? []).flatMap((r) => {
      const repo = byKey.get(r.repoKey);
      return repo ? [{ repo, branch: r.branch, headSha: r.headSha }] : [];
    })
    // A member without per-repo rows in a multi-repo project: which repo holds it is unknown.
    : repos.length === 1 ? [{ repo: repos[0]!, branch: member.branch, headSha: member.headSha }] : [];
  if (branches.length === 0) return null;

  let open = 0;
  for (const { repo, branch, headSha } of branches) {
    const review = await openReviewFor(repo, branch, deps);
    if (review === 'unknown') { open += 1; continue; }
    if (!review) continue;
    open += 1;
    if (review.changesRequested) return 'had changes requested';
    if (review.headSha && headSha && !sameCommit(review.headSha, headSha)) {
      return polyrepo ? `branch gained commits in ${repo.repoKey}` : 'branch gained commits';
    }
  }
  return open === 0 && unresolved === 0 ? 'has no open PR or MR any more (closed or merged)' : null;
}

/** The reconciler dep for one project: its member repos (polyrepo) or the project repo itself. */
export function departureEvidenceFor(
  projectPath: string,
  config: ProjectConfig,
): (member: UatGenerationMember) => Promise<string | null> {
  // Resolved on first use: the train-on pass never asks.
  let repos: DepartureRepo[] | undefined;
  return async (member) => {
    // PAN-6944: a member that gained member projects leaves the batch; its merge set owns it now.
    if (excludedAsSpanning(member.issueId)) return spanningRefusal('batch promotion');
    repos ??= config.workspace?.type === 'polyrepo'
      ? memberReposForProject(projectPath, config).map((r) => ({ repoKey: r.repoKey, repoPath: r.repoPath, forge: r.forge }))
      : [{ repoKey: config.name ?? projectPath, repoPath: projectPath, forge: forgeForProject(projectPath) }];
    if (await memberDepartureEvidence(member, repos, knownListings) === null) return null;
    return memberDepartureEvidence(member, repos);
  };
}
