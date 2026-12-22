import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetAutoRequeueCountsForTests, autoRequeueCount, MAX_AUTO_REQUEUE, setAutoRequeueCount, withWebhookBreaker,
} from '../../../../src/lib/cloister/review-request-breaker.js';
import type { RequestReviewStartOptions, StartRequestReviewOutcome } from '../../../../src/lib/cloister/request-review-pipeline.js';

/** A pipeline whose verification passes: every accepted request spawns a review. */
const pipeline = vi.fn(async (_issueId: string, options?: RequestReviewStartOptions): Promise<StartRequestReviewOutcome> => {
  options?.onReviewSpawned?.();
  return { started: true };
});

beforeEach(() => {
  _resetAutoRequeueCountsForTests();
  pipeline.mockClear();
});

describe('withWebhookBreaker (PAN-6285)', () => {
  const start = withWebhookBreaker(pipeline);

  it('starts a review each time a PR is readied, until the limit, and then never reaches the pipeline', async () => {
    for (let toggle = 0; toggle < MAX_AUTO_REQUEUE; toggle += 1) {
      await expect(start('PAN-1', { source: 'webhook' })).resolves.toEqual({ started: true });
    }
    await expect(start('pan-1', { source: 'webhook' })).resolves.toEqual({ started: false, reason: 'circuit-breaker' });
    expect(pipeline).toHaveBeenCalledTimes(MAX_AUTO_REQUEUE);
    // Another issue has its own count.
    await expect(start('PAN-2', { source: 'webhook' })).resolves.toEqual({ started: true });
  });

  it('shares one count with the HTTP route', async () => {
    setAutoRequeueCount('PAN-1', MAX_AUTO_REQUEUE);
    await expect(start('PAN-1', { source: 'webhook' })).resolves.toEqual({ started: false, reason: 'circuit-breaker' });
  });

  it('counts only reviews that were spawned, and still tells the caller', async () => {
    pipeline.mockResolvedValueOnce({ started: false, reason: 'already-running' });
    await start('PAN-1', { source: 'webhook' });
    expect(autoRequeueCount('PAN-1')).toBe(0);
    const onReviewSpawned = vi.fn();
    await start('PAN-1', { source: 'webhook', onReviewSpawned });
    expect(autoRequeueCount('PAN-1')).toBe(1);
    expect(onReviewSpawned).toHaveBeenCalledTimes(1);
  });

  it('leaves every other source to its own rules', async () => {
    setAutoRequeueCount('PAN-1', MAX_AUTO_REQUEUE);
    await expect(start('PAN-1', { source: 'pan-review-request' })).resolves.toEqual({ started: true });
    expect(autoRequeueCount('PAN-1')).toBe(MAX_AUTO_REQUEUE);
  });
});
