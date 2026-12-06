/**
 * PAN-6178: a verification verdict that failed only because the CI test job
 * was red, and what happens when that job re-runs green on the same head.
 *
 * In `verification.tests: ci` mode the runner fails the `test` gate when the
 * newest CI test result for the verified head is red, and stamps that head on
 * the artifact (`ciTestHead`). GitHub's rollup keeps only the newest check run
 * per name, so a failed job re-run green on the same head turns the PR green.
 * The verdict must follow it: the green CI webhook re-requests verification
 * through the guarded review door, and close-out row 3 reads the PR's newest
 * test-check conclusions for the stamped head. See docs/PIPELINE-GATES.md,
 * "A CI test job re-run green".
 */
import { getGuardedReviewRequester } from './request-review-pipeline.js';
import type { VerificationArtifact } from './verification-artifact.js';
import { TEST_GATE_NAME } from './verification-tests-mode.js';

/**
 * The PR head (eight chars) whose red CI test job failed this verdict, or
 * undefined when the verdict is anything else: a pass, a local gate failure,
 * or an artifact written before PAN-6178 stamped the head.
 */
export function ciTestFailureHead(artifact: VerificationArtifact | null | undefined): string | undefined {
  if (!artifact || artifact.outcome !== 'failed' || artifact.failedCheck !== TEST_GATE_NAME) return undefined;
  return artifact.ciTestHead || undefined;
}

/** True when `head8` is the head `ciTestHead` names (either may be the longer sha). */
export function isCiTestHead(ciTestHead: string, head: string | undefined): boolean {
  if (!head) return false;
  return head.startsWith(ciTestHead) || ciTestHead.startsWith(head);
}

export interface ReverifyDeps {
  /** The guarded review request; defaults to the one the review route registers. */
  requestReview?: (issueId: string, options: { message: string; source: 'webhook'; overdeckInitiated: true }) => Promise<{ kind: string }>;
}

/**
 * Re-request verification for a head whose CI test job is now green. The
 * guarded door refuses a merged PR, a run in flight and a tripped breaker, so
 * this never starts a second run. Never throws; returns the door's outcome
 * kind, or `no-requester` when this process never loaded the review route.
 */
export async function reverifyAfterCiTestGreen(issueId: string, head8: string, deps: ReverifyDeps = {}): Promise<string> {
  try {
    const requestReview = deps.requestReview ?? getGuardedReviewRequester() ?? undefined;
    if (!requestReview) {
      console.warn(`[ci-test-reverify] No guarded review requester registered — ${issueId} @ ${head8} not re-verified`);
      return 'no-requester';
    }
    const outcome = await requestReview(issueId, {
      message: `The CI test job re-ran green on ${head8}; re-verifying the head its earlier failure blocked (PAN-6178)`,
      source: 'webhook',
      // Overdeck asks, not the agent: the issue's own continue file is not dirt (PAN-5925).
      overdeckInitiated: true,
    });
    console.log(`[ci-test-reverify] ${issueId} @ ${head8}: CI test job green after a CI-red verdict; re-verify ${outcome.kind}`);
    return outcome.kind;
  } catch (err) {
    console.warn(`[ci-test-reverify] Could not re-verify ${issueId} @ ${head8}: ${err instanceof Error ? err.message : String(err)}`);
    return 'error';
  }
}

/**
 * PAN-6178: close-out row 3's reading of a CI-red verdict against the PR's
 * newest test checks. `pass` when the test checks are green on the stamped
 * head and the run skipped no local gate; `no-verdict` when they are green but
 * the run skipped gates (nothing proved them); null when the failure stands.
 */
export function ciTestFailureSuperseded(
  artifact: VerificationArtifact | null | undefined,
  pr: { headSha: string | undefined; testChecksGreen: boolean },
): 'pass' | 'no-verdict' | null {
  const head = ciTestFailureHead(artifact);
  if (!head || !pr.testChecksGreen || !isCiTestHead(head, pr.headSha)) return null;
  return (artifact?.notRun?.length ?? 0) > 0 ? 'no-verdict' : 'pass';
}
