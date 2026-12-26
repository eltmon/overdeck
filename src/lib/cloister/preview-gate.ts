/**
 * PAN-7396: the merge gate for a look that repeats every minute. The gate is
 * the same; its two GitHub reads (the PR's facts and its reviews) are made once
 * per change of the PR. A merge asks `evaluateIssueMergeGate` itself.
 */
import { gitHubLocalState } from '../github-state/local-state.js';
import { defaultReadGitHubReviews, type GitHubReviewsAtHead, type ReadGitHubReviews } from './forge-approval-at-head.js';
import { evaluateIssueMergeGate, type MergeGateOptions, type MergeGateResult } from './merge-gate.js';
import { perPrChange, previewPrFacts } from './pr-facts-preview.js';

const reviews = perPrChange<GitHubReviewsAtHead>(
  // Read before GitHub caught up with a push that the local state already shows.
  (read, located) => located.kind === 'found' && read.headRefOid?.toLowerCase() !== located.pr.headSha?.toLowerCase(),
  'reviews',
);

export function resetPreviewGateForTests(): void {
  reviews.clear();
}

/** The reviews of a PR, read again only when the PR changed. A failed read is tried again after a few minutes. */
export const previewReviews: ReadGitHubReviews = async (repo, number) => {
  const pr = gitHubLocalState()?.pullRequest(repo, number)?.value;
  if (!pr) return defaultReadGitHubReviews(repo, number);
  return reviews.get(`${repo}#${number}`, { kind: 'found', repository: repo, pr }, () => defaultReadGitHubReviews(repo, number));
};

/** Not ready, with `facts.error` set, while the local state does not know the PR. */
export async function previewIssueMergeGate(issueId: string, _deps: object = {}, options: MergeGateOptions = {}): Promise<MergeGateResult> {
  if (!gitHubLocalState()) return evaluateIssueMergeGate(issueId, {}, options);
  return evaluateIssueMergeGate(issueId, {
    getFacts: (id, read) => previewPrFacts(id, read?.preferBranch ? { preferBranch: read.preferBranch } : {}),
    readReviews: previewReviews,
  }, options);
}
