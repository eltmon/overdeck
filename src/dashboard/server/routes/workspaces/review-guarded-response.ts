/**
 * The HTTP answer of `POST /api/review/:issueId/request` for each outcome of
 * the guarded review request. Moved out of `review-pipeline.ts`.
 */
import type { HttpServerResponse } from 'effect/unstable/http';

import type { GuardedReviewRequestOutcome } from '../../../../lib/cloister/request-review-pipeline.js';
import { MAX_AUTO_REQUEUE } from '../../../../lib/cloister/review-request-breaker.js';
import { jsonResponse } from '../../http-helpers.js';

export function guardedReviewResponse(issueId: string, guarded: GuardedReviewRequestOutcome): HttpServerResponse.HttpServerResponse {
  switch (guarded.kind) {
    case 'already-merged':
      return jsonResponse({ success: false, alreadyMerged: true, message: guarded.message });
    case 'follow-up-unreadable':
    case 'pull-request-unreadable':
      return jsonResponse({ success: false, error: guarded.error, hint: 'Request review again once the forge answers.' }, { status: 503 });
    case 'tests-requeued':
      return jsonResponse({
        success: true,
        requeued: true,
        message: `Tests re-queued for ${issueId} (PR already approved)`,
      });
    case 'already-passed':
      return jsonResponse({
        success: true,
        alreadyPassed: true,
        message: `Review already passed for ${issueId}`,
      });
    case 'circuit-breaker':
      return jsonResponse(
        {
          success: false,
          error: 'Circuit breaker triggered',
          message: `Maximum automatic re-review requests (${MAX_AUTO_REQUEUE}) exceeded. Human intervention required.`,
          autoRequeueCount: guarded.autoRequeueCount,
          hint: 'A human must click the Review button to continue.',
        },
        { status: 429 }
      );
    case 'no-workspace':
      return jsonResponse({ success: false, error: 'Workspace does not exist' }, { status: 400 });
    case 'external-worktree':
      return jsonResponse({ success: false, error: guarded.error }, { status: 409 });
    case 'other-home':
      return jsonResponse({ success: false, error: guarded.error, refused: true }, { status: 409 });
    case 'dirty-workspace':
      return jsonResponse({ success: false, error: guarded.error }, { status: 400 });
    case 'awaiting-push':
      return jsonResponse({ success: false, error: guarded.error, code: 'awaiting-push' }, { status: 409 });
    case 'not-converging':
      return jsonResponse({ success: false, notConverging: true, error: guarded.error, code: 'not-converging' }, { status: 409 });
    case 'already-covered':
      return jsonResponse({ success: true, alreadyCovered: true, message: `The present commit of ${issueId.toUpperCase()} is being reviewed or has its verdict; the pull request event starts no second review` });
    case 'no-project':
      return jsonResponse(
        {
          success: false,
          error: `No project configured for ${issueId}. Add it to projects.yaml.`,
          autoRequeueCount: guarded.autoRequeueCount,
        },
        { status: 500 }
      );
    case 'deft-pipeline':
      return jsonResponse({ success: false, error: `${issueId.toUpperCase()} runs on Deft; Overdeck review is off` }, { status: 409 });
    case 'already-running':
      return jsonResponse({
        success: true,
        queued: true,
        alreadyRunning: true,
        message: `Verification already running for ${issueId.toUpperCase()}; review starts beside it, and its verdict counts when verification passes`,
      }, { status: 202 });
    case 'started':
      return jsonResponse({
        success: true,
        queued: true,
        message: `Verification started for ${issueId.toUpperCase()}; review starts beside it, and its verdict counts when verification passes`,
        autoRequeueCount: guarded.autoRequeueCount,
        remainingRequeues: MAX_AUTO_REQUEUE - guarded.autoRequeueCount,
      }, { status: 202 });
  }
}
