/**
 * The per-issue breaker on automatic review requests.
 *
 * It counts the reviews automatic requests have spawned for an issue in this
 * process: a counter of requests to THIS server, not a status, so it lives in
 * memory and resets with the process (PAN-3917: nothing derivable is stored).
 * `POST /api/review/:issueId/request` uses it against a work agent that loops.
 * PAN-6285: the GitHub webhook uses the same count, because a PR that moves
 * between draft and ready asks for a review each time.
 */
import type { RequestReviewStarter, StartRequestReviewOutcome, RequestReviewStartOptions } from './request-review-pipeline.js';

export const MAX_AUTO_REQUEUE = 25;

const autoRequeueCounts = new Map<string, number>();

export function autoRequeueCount(issueId: string): number {
  return autoRequeueCounts.get(issueId.toUpperCase()) ?? 0;
}

/** Record that automatic requests have now spawned `count` reviews. */
export function setAutoRequeueCount(issueId: string, count: number): void {
  autoRequeueCounts.set(issueId.toUpperCase(), count);
}

/** Test seam: forget every re-request count. */
export function _resetAutoRequeueCountsForTests(): void {
  autoRequeueCounts.clear();
}

/**
 * `start` with the breaker on requests from the webhook, PR adoption included.
 * It answers before `start` runs, so a refused request moves no tracker state
 * and journals nothing. Every other source passes through: the HTTP route
 * applies the breaker itself.
 */
export function withWebhookBreaker(
  start: (issueId: string, options?: RequestReviewStartOptions) => Promise<StartRequestReviewOutcome>,
): RequestReviewStarter {
  return async (issueId, options = {}) => {
    if (options.source !== 'webhook') return start(issueId, options);
    const count = autoRequeueCount(issueId);
    if (count >= MAX_AUTO_REQUEUE) return { started: false, reason: 'circuit-breaker' };
    return start(issueId, {
      ...options,
      onReviewSpawned: () => {
        setAutoRequeueCount(issueId, count + 1);
        options.onReviewSpawned?.();
      },
    });
  };
}
