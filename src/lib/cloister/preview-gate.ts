/**
 * PAN-7396: the merge gate for a look that repeats every minute. The gate is
 * the same; what it needs of the PR is read once per change of it. A merge asks
 * `evaluateIssueMergeGate` itself.
 */
import { gitHubLocalState } from '../github-state/local-state.js';
import { evaluateIssueMergeGate, type MergeGateOptions, type MergeGateResult } from './merge-gate.js';
import { lookedReviews, lookLogins, previewPrFacts } from './pr-facts-preview.js';

/** Not ready, with `facts.error` set, while the local state does not know the PR. */
export async function previewIssueMergeGate(issueId: string, _deps: object = {}, options: MergeGateOptions = {}): Promise<MergeGateResult> {
  if (!gitHubLocalState()) return evaluateIssueMergeGate(issueId, {}, options);
  return evaluateIssueMergeGate(issueId, {
    getFacts: (id, read) => previewPrFacts(id, read?.preferBranch ? { preferBranch: read.preferBranch } : {}),
    readReviews: lookedReviews, overdeckLogins: lookLogins,
  }, options);
}
