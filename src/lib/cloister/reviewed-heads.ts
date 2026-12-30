/**
 * PAN-5782, PAN-5786: the head of each repo that a polyrepo review approved.
 *
 * The merge gate judges one pull request head. A polyrepo issue merges one
 * pull request per repo, and nothing tied the other repos' commits to what the
 * review read, so a commit pushed after a refusal (a reset that lost its
 * lease, an agent's re-push, an operator who followed "push the workspace")
 * became the next attempt's starting point and merged unreviewed.
 *
 * The record is made at the moment of approval. The approval itself is on the
 * forge, but a GitLab member MR can only report that it is approved, never at
 * which commit, so the forge cannot carry a per-repo head on both forges. The
 * merge reads the record as a restriction only: the forge's approval is still
 * required, and a missing, superseded, unproven or unreadable record refuses.
 *
 * PAN-5786: the record is the server's (`review-run-records.ts`), never the
 * workspace journal, which the work agent can write. A run's `dispatched` row
 * holds the workspace snapshot its run id hashes
 * (`agent-<issue>-review-<sha1(anchor)[:8]>`, `review-run-head.ts`); the
 * approval's `verdict` row holds the snapshot the server read at verdict time,
 * recorded only when it hashes to that digest. That proves the workspace was
 * still at the heads the review read. {@link serverReviewedHeads} is what both
 * merge paths read: the per-issue merge route (`triggerMerge`) and the UAT
 * batch promote (`uat-reviewed-heads.ts`).
 *
 * {@link recordedReviewedHeads} reads the PAN-5782 journal record. Only the
 * one-time boot import of approvals made before PAN-5786
 * (`review-records-legacy-import.ts`) calls it.
 *
 * PAN-8021: an issue of a project that stays on this computer records its
 * verdict here too. It has one repository, so its snapshot is the bare commit
 * SHA, its run id ends in the first 8 characters of that, and its heads are
 * `{ '': sha }`.
 */
import { createHash } from 'node:crypto';

import { getAgentState } from '../agents/agent-state-read.js';
import { parseCompositeSnapshot, snapshotWorkspaceHeads } from '../git-utils.js';
import { tryReadPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import { newestDispatch, newestVerdictFor, type ReviewRunRecord } from './review-run-records.js';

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

/** The snapshot of a single repository: its commit, with no repo key. */
function bareCommit(anchor: string): string | null {
  const sha = anchor.toLowerCase();
  return FULL_SHA.test(sha) ? sha : null;
}

function anchorDigest(anchor: string): string {
  return bareCommit(anchor)?.slice(0, 8) ?? createHash('sha1').update(anchor).digest('hex').slice(0, 8);
}

/** Every repo head of a snapshot, or null when one is not a full SHA. */
function headsOf(anchor: string): ReviewedHeads | null {
  const single = bareCommit(anchor);
  if (single) return { '': single };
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

/** True when `anchor` is the snapshot review run `runId`'s id was derived from. */
export function anchorMatchesRun(anchor: string | null | undefined, runId: string, issueId: string): boolean {
  const digest = runDigest(runId, issueId);
  return Boolean(anchor?.trim() && digest && anchorDigest(anchor.trim()) === digest);
}

function reReview(issueId: string, why: string): string {
  return `Cannot merge: ${why}. Re-request review (\`pan review request ${issueId}\`) to record each repo's reviewed head, then merge again`;
}

/** What the journal reader needs besides the journal; injectable for tests. */
export interface ReviewedHeadsDeps {
  /** The workspace snapshot now (`snapshotWorkspaceHeads`), for an approval recorded before PAN-5782. */
  snapshot: () => Promise<string | null | undefined>;
  /** The run id the review agent's state names (`reviewRunId`), or null. */
  reviewAgentRunId: () => string | null | undefined;
}

/** Reviewed heads proven against a review run: the heads, the run, and the snapshot they hash as. */
export interface ProvenReviewedHeads {
  heads: ReviewedHeads;
  runId: string;
  /** The snapshot string whose digest is the run id's, in the order it was hashed. */
  anchor: string;
  backfilled?: true;
}

/**
 * The reviewed heads the newest review round recorded in the workspace
 * journal (PAN-5782), or the refusal. Since PAN-5786 only the one-time boot
 * import of earlier approvals reads this; the merge never does.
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
): Promise<ProvenReviewedHeads | { refusal: string }> {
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
): Promise<ProvenReviewedHeads | { refusal: string }> {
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
    // A JSON object puts integer-like keys first, so the order the snapshot
    // was hashed in may be lost: try the stored order, then the workspace's.
    let anchor = anchorOf(Object.entries(heads));
    if (anchorDigest(anchor) !== digest) {
      const order = [...parseCompositeSnapshot((await deps.snapshot())?.trim()).keys()];
      if (order.length === Object.keys(heads).length && order.every(repoKey => repoKey in heads)) {
        anchor = anchorOf(order.map(repoKey => [repoKey, heads[repoKey]] as const));
      }
    }
    const recorded = anchorDigest(anchor);
    if (recorded !== digest) return { refusal: reReview(issueId, `the recorded reviewed heads (${recorded}) are not the ones review run ${runId} read`) };
    return { heads, runId, anchor };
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
  return { heads, runId, anchor: snapshot, backfilled: true };
}

function anchorOf(pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs.map(([repoKey, sha]) => `${repoKey}@${sha}`).join(' ');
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
export function journalReviewedHeads(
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
): Promise<ProvenReviewedHeads | { refusal: string }> {
  return recordedReviewedHeads(tryReadPipelineJournal(workspacePath), issueId, deps);
}

/**
 * PAN-5786: the reviewed heads the server recorded for the newest review run,
 * or the refusal. `records` are the issue's `review_run_records` rows, oldest
 * first.
 *
 * The newest dispatched run decides: its newest verdict, recorded after it was
 * dispatched, must be an approval whose heads were proven. An approval of an
 * earlier run never stands in for a newer run, and a run dispatched again
 * after its verdict (a new round) needs a new verdict. The recorded snapshot
 * is re-hashed verbatim, so the repo order it was hashed in is kept.
 */
export function serverReviewedHeads(records: readonly ReviewRunRecord[], issueId: string): ProvenReviewedHeads | { refusal: string } {
  const dispatch = newestDispatch(records);
  if (!dispatch) return { refusal: reReview(issueId, 'no review run of this issue is on the dashboard server\'s record') };
  const { runId } = dispatch.record;
  const verdict = newestVerdictFor(records, runId, dispatch.index);
  if (!verdict) {
    return { refusal: reReview(issueId, `review run ${runId}, dispatched at ${new Date(dispatch.record.recordedAt).toISOString()}, has recorded no verdict`) };
  }
  if (verdict.verdict !== 'APPROVED') return { refusal: reReview(issueId, 'the newest review verdict is not an approval') };
  if (verdict.unproven) return { refusal: reReview(issueId, `the newest review approval recorded no reviewed heads: ${verdict.unproven}`) };
  const anchor = verdict.anchor?.trim();
  const heads = anchor ? headsOf(anchor) : null;
  const digest = runDigest(runId, issueId);
  if (!anchor || !heads || !digest || anchorDigest(anchor) !== digest) {
    return { refusal: reReview(issueId, `the recorded reviewed heads are not the ones review run ${runId} read`) };
  }
  return { heads, runId, anchor };
}

/**
 * The reviewed head of one repo, or why there is none. Every merge path
 * compares a repo's commit with this and never falls back to the pushed
 * branch.
 */
export function reviewedHeadFor(reviewed: Readonly<ReviewedHeads>, repoKey: string, issueId: string): { head: string } | { refusal: string } {
  const head = reviewed[repoKey]?.trim();
  if (head) return { head };
  return { refusal: `Cannot merge: the review recorded no reviewed head for ${repoKey}. Re-request review (\`pan review request ${issueId}\`) to record each repo's reviewed head, then merge again` };
}
