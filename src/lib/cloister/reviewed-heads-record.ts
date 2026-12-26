/**
 * PAN-5786: the server's writes and merge-time read of the review run record
 * (`review-run-records.ts`).
 *
 * - {@link recordReviewDispatch}: `spawnReviewRoleForIssue` calls it when a
 *   review run starts or resumes, full or quick.
 * - {@link recordReviewVerdict}: the `POST /api/review/:issueId/verdict-record`
 *   route calls it when `pan admin specialists done review` posts a polyrepo
 *   verdict. The caller names only the run and the verdict; the server reads
 *   the heads itself.
 * - {@link reviewedHeadsForMerge}: the per-issue merge route and the UAT batch
 *   promote read the recorded heads through it.
 */
import { snapshotWorkspaceHeads } from '../git-utils.js';
import { getReviewWorkspacePath } from '../overdeck/issue-projects.js';
import { ensureLegacyReviewImport } from './review-records-legacy-import.js';
import {
  appendReviewRunRecord,
  listReviewRunRecords,
  newestDispatch,
  newestVerdictFor,
  type ReviewRecordVerdict,
  type ReviewRunMode,
} from './review-run-records.js';
import { anchorMatchesRun, reviewedHeadsToRecord, serverReviewedHeads, type ProvenReviewedHeads } from './reviewed-heads.js';

/**
 * Record that review run `runId` was dispatched. The snapshot is kept only when
 * it is the one the run id hashes, which it is unless the workspace moved in
 * the moment since the id was derived. Never throws: a review that starts
 * without its record cannot have its polyrepo approval proven, so the merge
 * refuses it, which is the safe side.
 */
export async function recordReviewDispatch(input: { issueId: string; workspace: string; runId: string; mode: ReviewRunMode }): Promise<void> {
  try {
    // An import still running could otherwise append a legacy approval after this run's dispatch.
    await ensureLegacyReviewImport();
    const snapshot = (await snapshotWorkspaceHeads(input.issueId, input.workspace))?.trim();
    appendReviewRunRecord({
      issueId: input.issueId,
      runId: input.runId,
      kind: 'dispatched',
      mode: input.mode,
      anchor: snapshot && anchorMatchesRun(snapshot, input.runId, input.issueId) ? snapshot : null,
      source: 'review-dispatch',
    });
  } catch (error) {
    console.warn(`[review-agent] Could not record the dispatch of ${input.runId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type RecordReviewVerdictResult =
  | { recorded: true; verdict: ReviewRecordVerdict; anchor?: string; unproven?: string; repeated?: true }
  | { recorded: false; reason: string };

export interface RecordReviewVerdictDeps {
  /** The workspace snapshot now, read by the server. */
  snapshot: (issueId: string) => Promise<string | null | undefined>;
}

const defaultVerdictDeps: RecordReviewVerdictDeps = {
  snapshot: async (issueId) => {
    const workspace = getReviewWorkspacePath(issueId);
    return workspace ? snapshotWorkspaceHeads(issueId, workspace) : null;
  },
};

/**
 * Record a review verdict for the newest dispatched run of an issue.
 *
 * The run must be the newest one the server dispatched; a verdict for any
 * other run records nothing. An approval records the snapshot the server
 * reads now, but only when it hashes to the run id (`reviewedHeadsToRecord`)
 * and is the snapshot recorded at dispatch (a dispatch with no recorded
 * snapshot proves nothing); otherwise it records why the heads
 * are unproven, and the merge refuses until a new review. The same verdict
 * posted again for the run (a replayed `pan admin specialists done`) returns
 * the first record unchanged, except an unproven approval, which is proven
 * again.
 */
export async function recordReviewVerdict(
  input: { issueId: string; runId: string; verdict: ReviewRecordVerdict },
  deps: RecordReviewVerdictDeps = defaultVerdictDeps,
): Promise<RecordReviewVerdictResult> {
  const issueId = input.issueId.toUpperCase();
  await ensureLegacyReviewImport();
  const records = listReviewRunRecords(issueId);
  const dispatch = newestDispatch(records);
  if (!dispatch || dispatch.record.runId !== input.runId) {
    return {
      recorded: false,
      reason: `review run ${input.runId} is not the newest review run the dashboard dispatched for ${issueId}`
        + (dispatch ? ` (that is ${dispatch.record.runId})` : ' (none is on record)'),
    };
  }
  const earlier = newestVerdictFor(records, input.runId, dispatch.index);
  // An unproven approval grants nothing, so a replay proves it again (a
  // transient read failure must not cost a new review); the dispatch snapshot
  // check below still applies.
  if (earlier?.verdict === input.verdict && !earlier.unproven) {
    return {
      recorded: true,
      verdict: input.verdict,
      ...(earlier.anchor ? { anchor: earlier.anchor } : {}),
      ...(earlier.unproven ? { unproven: earlier.unproven } : {}),
      repeated: true,
    };
  }
  if (input.verdict !== 'APPROVED') {
    appendReviewRunRecord({ issueId, runId: input.runId, kind: 'verdict', verdict: input.verdict, source: 'verdict-route' });
    return { recorded: true, verdict: input.verdict };
  }

  const snapshot = (await deps.snapshot(issueId).catch(() => null))?.trim();
  const proven = reviewedHeadsToRecord({ issueId, anchor: snapshot, runId: input.runId });
  let unproven = 'heads' in proven ? undefined : proven.reason;
  // The 8-hex digest alone can collide; the full snapshot from dispatch cannot.
  if (!unproven && dispatch.record.anchor === null) unproven = 'the workspace snapshot was not recorded when the review run was dispatched';
  if (!unproven && dispatch.record.anchor !== snapshot) unproven = 'the workspace is not at the snapshot the review run was dispatched at';
  const record = appendReviewRunRecord({
    issueId,
    runId: input.runId,
    kind: 'verdict',
    verdict: 'APPROVED',
    ...(unproven ? { unproven } : { anchor: snapshot }),
    source: 'verdict-route',
  });
  return unproven
    ? { recorded: true, verdict: 'APPROVED', unproven }
    : { recorded: true, verdict: 'APPROVED', anchor: record.anchor ?? undefined };
}

/** The reviewed heads the server recorded for an issue's newest review run, or the refusal. */
export async function reviewedHeadsForMerge(issueId: string): Promise<ProvenReviewedHeads | { refusal: string }> {
  await ensureLegacyReviewImport();
  return serverReviewedHeads(listReviewRunRecords(issueId), issueId.toUpperCase());
}
