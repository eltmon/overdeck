/**
 * PAN-5782: the head of each repo that a polyrepo review approved.
 *
 * The merge gate judges one pull request head. A polyrepo issue merges one
 * pull request per repo, and nothing tied the other repos' commits to what the
 * review read, so the merge compared each repo with its pushed branch. A
 * commit pushed after a refusal (a reset that lost its lease, an agent's
 * re-push, an operator who followed "push the workspace") then became the next
 * attempt's starting point, and merged unreviewed.
 *
 * The fix records the heads at the moment of approval. The approval itself is
 * on the forge, but a GitLab member MR can only report that it is approved,
 * never at which commit, so the forge cannot carry a per-repo head on both
 * forges. The record goes beside the single reviewed head the journal's
 * `review.verdict` entry already carries (`headSha`): `reviewedHeads`, keyed
 * by repo key. The merge reads it as a restriction only. The forge's approval
 * is still required, and a missing, superseded or unreadable record refuses.
 *
 * The heads come from the workspace snapshot at verdict time, and only when
 * that snapshot hashes to the digest in the review's run id
 * (`agent-<issue>-review-<sha1(anchor)[:8]>`, `review-run-head.ts`). That
 * proves the workspace is still at the heads the review read. A mismatch
 * records nothing, so the merge refuses until a new review records them.
 */
import { createHash } from 'node:crypto';

import { parseCompositeSnapshot } from '../git-utils.js';
import { tryReadPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';

/** The reviewed head of each repo, by repo key (full SHAs). */
export type ReviewedHeads = Record<string, string>;

/** Journal entries that start a new review round, so an earlier approval's heads no longer stand. */
const NEW_ROUND_TYPES: ReadonlySet<PipelineJournalEntry['type']> = new Set([
  'review.requested',
  'review.dispatched',
  'review.redispatched',
  'review.stale-approval-rerequested',
  'review.approval-carried',
]);

/** The 8-hex digest a polyrepo review's run id carries, or null. */
function runDigest(runId: string | null | undefined, issueId: string): string | null {
  const prefix = `agent-${issueId.toLowerCase()}-review-`;
  if (!runId?.startsWith(prefix)) return null;
  const digest = runId.slice(prefix.length).toLowerCase();
  return /^[0-9a-f]{8}$/.test(digest) ? digest : null;
}

/**
 * The heads to record with a polyrepo approval, or why none can be.
 *
 * `anchor` is the workspace snapshot now (`snapshotWorkspaceHeads`). With a
 * run id, the snapshot must hash to the run id's digest. An operator who
 * records a verdict with no review run (`withoutRun`) approves what the
 * workspace holds now, so the snapshot is recorded as it is.
 */
export function reviewedHeadsToRecord(input: {
  issueId: string;
  anchor: string | null | undefined;
  runId: string | null | undefined;
  withoutRun?: boolean;
}): { heads: ReviewedHeads } | { reason: string } {
  const anchor = input.anchor?.trim();
  if (!anchor) return { reason: 'the workspace heads could not be read' };
  const heads = Object.fromEntries(parseCompositeSnapshot(anchor));
  if (Object.keys(heads).length === 0) return { reason: `the workspace snapshot "${anchor.slice(0, 80)}" names no repo heads` };
  if (input.withoutRun) return { heads };
  const digest = runDigest(input.runId, input.issueId);
  if (!digest) return { reason: `the review run id ${input.runId ?? '(none)'} names no workspace snapshot` };
  const now = createHash('sha1').update(anchor).digest('hex').slice(0, 8);
  if (now !== digest) return { reason: `the workspace moved since the review read it (snapshot ${now}, review run ${digest})` };
  return { heads };
}

function reReview(issueId: string, why: string): string {
  return `Cannot merge: ${why}. Re-request review (\`pan review request ${issueId}\`) to record each repo's reviewed head, then merge again`;
}

/**
 * The reviewed heads the newest review round recorded, or the refusal. The
 * newest review step decides: an approval carrying `reviewedHeads` passes;
 * a rejection, a later review request, or an approval without them (one
 * recorded before PAN-5782, or one whose snapshot could not be proven)
 * refuses. An older approval is never used in place of a newer step.
 */
export function recordedReviewedHeads(
  entries: readonly PipelineJournalEntry[] | null,
  issueId: string,
): { heads: ReviewedHeads } | { refusal: string } {
  if (entries === null) return { refusal: reReview(issueId, 'the pipeline journal, which holds the reviewed head of each repo, could not be read') };
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (NEW_ROUND_TYPES.has(entry.type)) {
      return { refusal: reReview(issueId, `a review round started at ${entry.at} (${entry.type}) has recorded no approval since`) };
    }
    if (entry.type !== 'review.verdict') continue;
    if (entry.data?.['verdict'] !== 'APPROVED') return { refusal: reReview(issueId, 'the newest review verdict is not an approval') };
    const heads = validHeads(entry.data?.['reviewedHeads']);
    if (!heads) return { refusal: reReview(issueId, 'the newest review approval recorded no reviewed head per repo') };
    return { heads };
  }
  return { refusal: reReview(issueId, 'no review approval recorded a reviewed head per repo') };
}

function validHeads(value: unknown): ReviewedHeads | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const heads: ReviewedHeads = {};
  for (const [repoKey, sha] of Object.entries(value)) {
    if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sha)) return null;
    heads[repoKey] = sha.toLowerCase();
  }
  return Object.keys(heads).length > 0 ? heads : null;
}

/** {@link recordedReviewedHeads} for a workspace's journal. An unreadable journal refuses. */
export function reviewedHeadsForMerge(workspacePath: string, issueId: string): { heads: ReviewedHeads } | { refusal: string } {
  return recordedReviewedHeads(tryReadPipelineJournal(workspacePath), issueId);
}
