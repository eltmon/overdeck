/**
 * PAN-5782: the head of each repo that a polyrepo review approved.
 *
 * The merge gate judges one pull request head. A polyrepo issue merges one
 * pull request per repo, and nothing tied the other repos' commits to what the
 * review read, so the per-issue merge route (`triggerMerge`) compared each repo
 * with its pushed branch. A commit pushed after a refusal (a reset that lost
 * its lease, an agent's re-push, an operator who followed "push the
 * workspace") then became the next attempt's starting point, and merged
 * unreviewed. The UAT batch promote builds from the pushed branches and does
 * not read this record yet.
 *
 * The record is made at the moment of approval. The approval itself is on the
 * forge, but a GitLab member MR can only report that it is approved, never at
 * which commit, so the forge cannot carry a per-repo head on both forges. The
 * record goes beside the single reviewed head the journal's `review.verdict`
 * entry already carries (`headSha`): `reviewedHeads`, keyed by repo key, with
 * the run id it was proven against (`reviewedRunId`). The merge reads it as a
 * restriction only: the forge's approval is still required, and a missing,
 * superseded, unproven or unreadable record refuses.
 *
 * The heads come from the workspace snapshot at verdict time, and only when
 * that snapshot hashes to the digest in the review's run id
 * (`agent-<issue>-review-<sha1(anchor)[:8]>`, `review-run-head.ts`). That
 * proves the workspace is still at the heads the review read. When it does
 * not, the approval records `reviewedHeadsUnproven` with the reason.
 *
 * The work agent can write the workspace journal, so the merge re-checks what
 * it can without a server-side record: the entry must come from
 * `pan admin specialists done`, its heads must hash to its run id's digest, and
 * the run must have been dispatched (a `review.dispatched` entry naming it, or,
 * for a quick review, which journals no dispatch, the review agent's
 * `reviewRunId`). This stops an accidental or careless entry, not a determined
 * forgery.
 */
import { createHash } from 'node:crypto';

import { getAgentState } from '../agents/agent-state-read.js';
import { parseCompositeSnapshot, snapshotWorkspaceHeads } from '../git-utils.js';
import { tryReadPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';

/** The reviewed head of each repo, by repo key (full SHAs). */
export type ReviewedHeads = Record<string, string>;

/** The `source` of a `review.verdict` entry that `pan admin specialists done` appended. */
export const VERDICT_SOURCE = 'pan-specialists-done';

/** Journal entries that start a new review round, so an earlier approval's heads no longer stand. */
const NEW_ROUND_TYPES: ReadonlySet<PipelineJournalEntry['type']> = new Set([
  'review.requested',
  'review.dispatched',
  'review.redispatched',
  'review.stale-approval-rerequested',
  'review.approval-carried',
]);

/** A full commit SHA (SHA-1 or SHA-256 object format). Abbreviated SHAs are never recorded or accepted. */
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The 8-hex digest a polyrepo review's run id carries, or null. */
function runDigest(runId: string | null | undefined, issueId: string): string | null {
  const prefix = `agent-${issueId.toLowerCase()}-review-`;
  if (!runId?.startsWith(prefix)) return null;
  const digest = runId.slice(prefix.length).toLowerCase();
  return /^[0-9a-f]{8}$/.test(digest) ? digest : null;
}

function anchorDigest(anchor: string): string {
  return createHash('sha1').update(anchor).digest('hex').slice(0, 8);
}

/** Every repo head of a snapshot, or null when one is not a full SHA. */
function headsOf(anchor: string): ReviewedHeads | null {
  const heads = Object.fromEntries(parseCompositeSnapshot(anchor));
  const entries = Object.entries(heads);
  if (entries.length === 0 || entries.some(([, sha]) => !FULL_SHA.test(sha.toLowerCase()))) return null;
  return Object.fromEntries(entries.map(([repoKey, sha]) => [repoKey, sha.toLowerCase()]));
}

/**
 * The heads to record with a polyrepo approval, or why none can be. `anchor`
 * is the workspace snapshot now (`snapshotWorkspaceHeads`); it must hash to
 * the run id's digest. A verdict with no review run proves nothing.
 */
export function reviewedHeadsToRecord(input: {
  issueId: string;
  anchor: string | null | undefined;
  runId: string | null | undefined;
}): { heads: ReviewedHeads } | { reason: string } {
  const anchor = input.anchor?.trim();
  if (!anchor) return { reason: 'the workspace heads could not be read' };
  const heads = headsOf(anchor);
  if (!heads) return { reason: `the workspace snapshot "${anchor.slice(0, 80)}" does not name a full commit SHA for every repo` };
  const digest = runDigest(input.runId, input.issueId);
  if (!digest) return { reason: `the review run id ${input.runId ?? '(none)'} names no workspace snapshot` };
  const now = anchorDigest(anchor);
  if (now !== digest) return { reason: `the workspace moved since the review read it (snapshot ${now}, review run ${digest})` };
  return { heads };
}

function reReview(issueId: string, why: string): string {
  return `Cannot merge: ${why}. Re-request review (\`pan review request ${issueId}\`) to record each repo's reviewed head, then merge again`;
}

/** What the reader needs besides the journal; injectable for tests. */
export interface ReviewedHeadsDeps {
  /** The workspace snapshot now (`snapshotWorkspaceHeads`), for an approval recorded before PAN-5782. */
  snapshot: () => Promise<string | null | undefined>;
  /** The run id the review agent's state names (`reviewRunId`), or null. */
  reviewAgentRunId: () => string | null | undefined;
}

/**
 * The reviewed heads the newest review round recorded, or the refusal.
 *
 * The newest review step decides: a rejection or a later review request
 * refuses, and an older approval is never used in place of a newer step. The
 * newest approval must come from `pan admin specialists done`, name a run id
 * whose run was dispatched, and then:
 *
 * - carry `reviewedHeads`, all full SHAs, which hash to the run id's digest; or
 * - carry neither `reviewedHeads` nor `reviewedHeadsUnproven` (an approval
 *   recorded before PAN-5782). The heads are backfilled from the workspace
 *   snapshot now, but only when it hashes to the run id's digest: the same
 *   proof the writer uses, so the workspace is still where the review read it.
 *
 * An approval whose heads could not be proven (`reviewedHeadsUnproven`) refuses.
 */
export async function recordedReviewedHeads(
  entries: readonly PipelineJournalEntry[] | null,
  issueId: string,
  deps: ReviewedHeadsDeps,
): Promise<{ heads: ReviewedHeads; backfilled?: true } | { refusal: string }> {
  if (entries === null) return { refusal: reReview(issueId, 'the pipeline journal, which holds the reviewed head of each repo, could not be read') };
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (NEW_ROUND_TYPES.has(entry.type)) {
      return { refusal: reReview(issueId, `a review round started at ${entry.at} (${entry.type}) has recorded no approval since`) };
    }
    if (entry.type !== 'review.verdict') continue;
    if (entry.data?.['verdict'] !== 'APPROVED') return { refusal: reReview(issueId, 'the newest review verdict is not an approval') };
    return approvalHeads(entry, entries.slice(0, index), issueId, deps);
  }
  return { refusal: reReview(issueId, 'no review approval recorded a reviewed head per repo') };
}

async function approvalHeads(
  entry: PipelineJournalEntry,
  earlier: readonly PipelineJournalEntry[],
  issueId: string,
  deps: ReviewedHeadsDeps,
): Promise<{ heads: ReviewedHeads; backfilled?: true } | { refusal: string }> {
  const data = entry.data ?? {};
  if (entry.source !== VERDICT_SOURCE) {
    return { refusal: reReview(issueId, `the newest review approval was not recorded by \`pan admin specialists done\` (source ${entry.source ?? 'none'})`) };
  }
  const runId = typeof data['reviewedRunId'] === 'string' ? data['reviewedRunId'] : typeof data['runId'] === 'string' ? data['runId'] : null;
  const digest = runDigest(runId, issueId);
  if (!runId || !digest) return { refusal: reReview(issueId, `the newest review approval names no review run whose snapshot it can be checked against (run id ${runId ?? 'none'})`) };
  const dispatched = earlier.some(prior => prior.type === 'review.dispatched' && prior.data?.['runId'] === runId)
    || deps.reviewAgentRunId() === runId;
  if (!dispatched) return { refusal: reReview(issueId, `no dispatch of review run ${runId} is on record`) };

  if (data['reviewedHeads'] !== undefined) {
    const heads = validHeads(data['reviewedHeads']);
    if (!heads) return { refusal: reReview(issueId, 'the newest review approval recorded reviewed heads that are not a full commit SHA per repo') };
    const recorded = anchorDigest(Object.entries(heads).map(([repoKey, sha]) => `${repoKey}@${sha}`).join(' '));
    if (recorded !== digest) return { refusal: reReview(issueId, `the recorded reviewed heads (${recorded}) are not the ones review run ${runId} read`) };
    return { heads };
  }
  if (data['reviewedHeadsUnproven'] !== undefined) {
    return { refusal: reReview(issueId, `the newest review approval recorded no reviewed heads: ${String(data['reviewedHeadsUnproven'])}`) };
  }
  // Recorded before PAN-5782: the same proof the writer uses, made now.
  const snapshot = (await deps.snapshot())?.trim();
  const heads = snapshot ? headsOf(snapshot) : null;
  if (!snapshot || !heads) return { refusal: reReview(issueId, 'the newest review approval recorded no reviewed head per repo, and the workspace heads could not be read to backfill them') };
  if (anchorDigest(snapshot) !== digest) {
    return { refusal: reReview(issueId, `the newest review approval recorded no reviewed head per repo, and the workspace moved since review run ${runId} read it`) };
  }
  return { heads, backfilled: true };
}

function validHeads(value: unknown): ReviewedHeads | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const heads: ReviewedHeads = {};
  for (const [repoKey, sha] of Object.entries(value)) {
    if (typeof sha !== 'string' || !FULL_SHA.test(sha.toLowerCase())) return null;
    heads[repoKey] = sha.toLowerCase();
  }
  return Object.keys(heads).length > 0 ? heads : null;
}

/** {@link recordedReviewedHeads} for a workspace's journal, with the live snapshot and review agent state. */
export function reviewedHeadsForMerge(
  workspacePath: string,
  issueId: string,
  deps: ReviewedHeadsDeps = {
    snapshot: () => snapshotWorkspaceHeads(issueId, workspacePath),
    reviewAgentRunId: () => {
      try {
        return getAgentState(`agent-${issueId.toLowerCase()}-review`)?.reviewRunId ?? null;
      } catch {
        return null;
      }
    },
  },
): Promise<{ heads: ReviewedHeads; backfilled?: true } | { refusal: string }> {
  return recordedReviewedHeads(tryReadPipelineJournal(workspacePath), issueId, deps);
}
