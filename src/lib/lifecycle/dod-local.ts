/**
 * PAN-8021: the Definition of Done of an issue that ends on this computer
 * (`localLanding`). No pull request, CI run or deploy exists to ask about, so the
 * server's own records and the local target branch answer, for the merged commit:
 *
 * - review, tests, verification: `review_run_records` and `local_pipeline_records`;
 * - merged: the `merged` record, while its commit is in the local target;
 * - post-merge: as for every issue, with the time of the record;
 * - main-verify, ship, deploy: do not apply, because nothing leaves the computer.
 *
 * The accept flags work as in `dod-gate.ts`.
 */
import { listLocalPipelineRecords } from '../cloister/local-pipeline-records.js';
import { listReviewRunRecords } from '../cloister/review-run-records.js';
import type { LocalLanding } from '../overdeck/derived-local-review.js';
import { openEpicMergedObserved, readIsOpenEpic } from './dod-gate.js';
import { checkPostMergeRow, defaultPostMergeRowDeps, type PostMergeRowDeps } from './dod-post-merge-row.js';
import { dodAcceptance, dodRowResult, judgeDodRows, type DodGateResult, type DodRowId, type DodRowResult } from './dod.js';
import type { LifecycleContext } from './types.js';

export interface LocalDodGateDeps {
  openEpic?: (issueId: string) => Promise<boolean>;
  postMerge?: Partial<PostMergeRowDeps>;
}

const DOES_NOT_LEAVE = 'the change was merged on this computer and does not leave it';

export async function evaluateLocalDodGate(
  ctx: LifecycleContext,
  landing: LocalLanding,
  opts: { acceptedRows?: DodRowId[]; acceptedBy?: string } = {},
  deps: LocalDodGateDeps = {},
): Promise<DodGateResult> {
  const acceptance = dodAcceptance(opts);
  const { record } = landing;
  const head = record?.head ?? null;
  const commit = head ? `commit ${head.slice(0, 8)}` : 'no merged commit';
  const approved = head !== null && listReviewRunRecords(ctx.issueId).some((review) =>
    review.kind === 'verdict' && review.verdict === 'APPROVED' && !review.unproven && review.anchor === head);
  const verified = head !== null && listLocalPipelineRecords(ctx.issueId).some((entry) => entry.kind === 'verified' && entry.head === head);
  const recorded = (id: DodRowId, found: boolean, what: string): DodRowResult =>
    dodRowResult(id, found ? 'pass' : 'miss', found ? `${what} is on record for ${commit}` : `${what} is not on record for ${commit}`);

  const merged = dodRowResult('merged', landing.merged ? 'pass' : 'miss', landing.reason);
  const postMerge = await checkPostMergeRow(ctx, merged, {
    ...defaultPostMergeRowDeps,
    readMergedAt: () => landing.merged && record ? new Date(record.recordedAt).toISOString() : undefined,
    ...deps.postMerge,
  });
  // PAN-5279: the merge of an open epic is one slice of it.
  if (landing.merged && await (deps.openEpic ?? readIsOpenEpic)(ctx.issueId)) {
    merged.status = 'miss';
    merged.observed = openEpicMergedObserved(ctx.issueId, merged.observed);
  }
  return judgeDodRows([
    recorded('review', approved, 'the approval of the review'),
    recorded('tests', verified, 'the passed test gate'),
    recorded('verification', verified, 'the passed verification'),
    merged,
    postMerge,
    dodRowResult('main-verify', 'skip', DOES_NOT_LEAVE),
    dodRowResult('ship', 'skip', DOES_NOT_LEAVE),
    dodRowResult('deploy', 'skip', DOES_NOT_LEAVE),
  ], acceptance, () => new Date().toISOString());
}

/**
 * What the ticket says at the close. The ticket can be public or a customer's,
 * so no path, branch, commit or link of the project goes into it; the rows of
 * the gate, which hold them, stay in the result of the close-out.
 */
export function localCloseComment(gate: DodGateResult): string {
  const passed = (id: DodRowId): boolean => gate.rows.some((row) => row.id === id && row.status === 'pass');
  if (!passed('merged')) return 'Closed. The change was not merged.';
  return passed('review') ? 'Done. The change was reviewed and merged.' : 'Done. The change was merged.';
}
