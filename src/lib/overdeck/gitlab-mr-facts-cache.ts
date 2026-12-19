/**
 * One GitLab MR's own facts (`glab mr view` plus the approvals endpoint),
 * cached per MR head for a minute (PAN-4753 WI-4, #5792).
 *
 * GitLab's MR list endpoint omits `head_pipeline` and `approved`, so the ready
 * set (`ready-set.ts`) and the derived state (`readMrWithGlab`) both read an
 * open MR's facts one MR at a time. They share this one cache, so an MR the
 * ready set already read costs the derived state no GitLab request: every
 * read counts against GitLab's per-user burst limit (PAN-5680).
 *
 * Keyed `<repoPath>|<iid>|<sha>`, so a push re-reads. A failed read is kept
 * for 15 seconds only: the derived state is read on request paths that poll
 * every few seconds, and a GitLab outage or rate limit must not start a
 * `glab mr view` per MR on every poll. The ready set's minute tick still
 * re-reads it on the next tick. This module has no runtime import of the forge reader: it loads
 * `pr-facts.js` on first use, as `ready-set.ts` did, so the derived-state
 * module graph does not pull it in.
 */
import type { PrFacts } from '../cloister/pr-facts.js';
import { createSettledTtlPromiseCache } from '../concurrency.js';
import { withDefaultGitHubCaller } from '../github-quota/caller-context.js';
import type { GitLabMergeRequestRow } from '../gitlab-merge-requests.js';

/** The listing-row fields a facts read needs (`GlabMrRow` is one). */
export type MrFactsRow = Omit<GitLabMergeRequestRow, 'source_branch'> & { source_branch?: string };

const MR_FACTS_TTL_MS = 60_000;
const FAILED_READ_TTL_MS = 15_000;

const gitlabMrFactsCache = createSettledTtlPromiseCache<string, PrFacts>(
  MR_FACTS_TTL_MS,
  () => Date.now(),
  (facts) => (facts.error ? FAILED_READ_TTL_MS : MR_FACTS_TTL_MS),
);

/** Reads one MR's facts from its listing row. */
export type GitLabMrFactsReader = (issueId: string, row: MrFactsRow) => Promise<PrFacts>;

export const defaultGitLabMrFactsReader: GitLabMrFactsReader = async (issueId, row) => {
  const { readGitLabMrFacts } = await import('../cloister/pr-facts.js');
  // PAN-5824: the boards and the ready set read here; the merge gate reads the MR itself.
  return withDefaultGitHubCaller('pr-cache', () => readGitLabMrFacts(issueId, { ...row, source_branch: row.source_branch ?? '' }));
};

/** The MR's facts at the row's head, from the shared cache. */
export function readCachedGitLabMrFacts(
  repoPath: string,
  issueId: string,
  row: MrFactsRow,
  read: GitLabMrFactsReader = defaultGitLabMrFactsReader,
): Promise<PrFacts> {
  return gitlabMrFactsCache(`${repoPath}|${row.iid}|${row.sha ?? ''}`, () => read(issueId, row));
}

/** Test seam. */
export function _resetGitLabMrFactsCacheForTests(): void {
  gitlabMrFactsCache.invalidate(undefined, { includeInFlight: true });
}
