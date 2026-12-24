import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRequestReviewPipeline } from '../../../../src/lib/cloister/request-review-pipeline.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('request review pipeline', () => {
  it('returns immediately while verification continues, then pushes before dispatch', async () => {
    vi.useFakeTimers();
    const pipeline = createRequestReviewPipeline();
    const order: string[] = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });

    const started = pipeline.start('PAN-2819', {
      verify: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10 * 60 * 1000));
        order.push('verified');
        return { outcome: 'passed' };
      },
      pushBranch: async () => { order.push('pushed'); },
      dispatchReview: async () => {
        order.push('dispatched');
        finish();
      },
      onVerificationFailed: vi.fn(),
      onVerificationError: vi.fn(),
    });

    expect(started).toBe(true);
    expect(pipeline.isInFlight('PAN-2819')).toBe(true);
    expect(order).toEqual([]);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await finished;

    expect(order).toEqual(['verified', 'pushed', 'dispatched']);
    expect(pipeline.isInFlight('PAN-2819')).toBe(false);
  });

  it('coalesces repeated requests while verification is active', async () => {
    vi.useFakeTimers();
    const pipeline = createRequestReviewPipeline();
    const verify = vi.fn(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
      return { outcome: 'passed' as const };
    });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const deps = {
      verify,
      pushBranch: vi.fn(async () => {}),
      dispatchReview: vi.fn(async () => { finish(); }),
      onVerificationFailed: vi.fn(),
      onVerificationError: vi.fn(),
    };

    expect(pipeline.start('PAN-2819', deps)).toBe(true);
    expect(pipeline.start('PAN-2819', deps)).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await finished;

    expect(deps.pushBranch).toHaveBeenCalledTimes(1);
    expect(deps.dispatchReview).toHaveBeenCalledTimes(1);
  });

  it('records failed verification without pushing or dispatching review', async () => {
    const pipeline = createRequestReviewPipeline();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const onVerificationFailed = vi.fn(() => { finish(); });
    const pushBranch = vi.fn(async () => {});
    const dispatchReview = vi.fn(async () => {});

    pipeline.start('PAN-2819', {
      verify: async () => ({
        outcome: 'failed',
        failedCheck: 'test',
        cycleCount: 1,
        maxCycles: 3,
      }),
      pushBranch,
      dispatchReview,
      onVerificationFailed,
      onVerificationError: vi.fn(),
    });
    await finished;

    expect(onVerificationFailed).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'failed',
      failedCheck: 'test',
    }));
    expect(pushBranch).not.toHaveBeenCalled();
    expect(dispatchReview).not.toHaveBeenCalled();
  });

  it('records deferred verification without pushing or dispatching review', async () => {
    const pipeline = createRequestReviewPipeline();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const outcome = {
      outcome: 'deferred' as const,
      reason: 'A dashboard deploy is queued',
    };
    const onVerificationDeferred = vi.fn(() => { finish(); });
    const pushBranch = vi.fn(async () => {});
    const dispatchReview = vi.fn(async () => {});

    const started = pipeline.start('PAN-3135', {
      verify: async () => outcome,
      pushBranch,
      dispatchReview,
      onVerificationFailed: vi.fn(),
      onVerificationError: vi.fn(),
      onVerificationDeferred,
    });
    await finished;

    expect(started).toBe(true);
    expect(onVerificationDeferred).toHaveBeenCalledWith(outcome);
    expect(pushBranch).not.toHaveBeenCalled();
    expect(dispatchReview).not.toHaveBeenCalled();
  });

  it('re-enters verification before review after a queued deploy clears', async () => {
    const pipeline = createRequestReviewPipeline();
    const order: string[] = [];
    let deployQueued = true;
    const verify = vi.fn(async () => {
      order.push('verify');
      return deployQueued
        ? { outcome: 'deferred' as const, reason: 'A dashboard deploy is queued' }
        : { outcome: 'passed' as const };
    });
    const deps = {
      verify,
      pushBranch: vi.fn(async () => { order.push('push'); }),
      dispatchReview: vi.fn(async () => { order.push('review'); }),
      onVerificationFailed: vi.fn(),
      onVerificationError: vi.fn(),
      onVerificationDeferred: vi.fn(),
    };

    expect(pipeline.start('PAN-3135', deps)).toBe(true);
    await vi.waitFor(() => expect(pipeline.isInFlight('PAN-3135')).toBe(false));
    expect(order).toEqual(['verify']);
    expect(deps.dispatchReview).not.toHaveBeenCalled();

    deployQueued = false;
    expect(pipeline.start('PAN-3135', deps)).toBe(true);
    await vi.waitFor(() => expect(pipeline.isInFlight('PAN-3135')).toBe(false));

    expect(order).toEqual(['verify', 'verify', 'push', 'review']);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('stops on deferred verification when no callback is configured', async () => {
    const pipeline = createRequestReviewPipeline();
    const pushBranch = vi.fn(async () => {});
    const dispatchReview = vi.fn(async () => {});

    const started = pipeline.start('PAN-3135', {
      verify: async () => ({
        outcome: 'deferred',
        reason: 'A dashboard deploy is queued',
      }),
      pushBranch,
      dispatchReview,
      onVerificationFailed: vi.fn(),
      onVerificationError: vi.fn(),
    });
    await vi.waitFor(() => expect(pipeline.isInFlight('PAN-3135')).toBe(false));

    expect(started).toBe(true);
    expect(pushBranch).not.toHaveBeenCalled();
    expect(dispatchReview).not.toHaveBeenCalled();
  });

  it('does not dispatch when the verified branch cannot be pushed', async () => {
    const pipeline = createRequestReviewPipeline();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const dispatchReview = vi.fn(async () => {});
    const onError = vi.fn(() => { finish(); });

    pipeline.start('PAN-2819', {
      verify: async () => ({ outcome: 'passed' }),
      pushBranch: async () => { throw new Error('push failed'); },
      dispatchReview,
      onVerificationFailed: vi.fn(),
      onVerificationError: vi.fn(),
      onError,
    });
    await finished;

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'push failed' }));
    expect(dispatchReview).not.toHaveBeenCalled();
  });

  describe('a review beside verification (PAN-7335)', () => {
    async function run(outcomes: { verify: (signal: () => void) => Promise<unknown>; settled?: boolean }) {
      const order: string[] = [];
      const step = (name: string) => vi.fn(async () => { order.push(name); });
      let settled = outcomes.settled ?? true;
      const pipeline = createRequestReviewPipeline();
      pipeline.start('PAN-7335', {
        verify: async (signal) => { const outcome = await outcomes.verify(signal); order.push('verified'); return outcome as never; },
        earlyReview: { start: step('early start'), settle: async () => { order.push('settled'); return settled; }, stop: step('stopped') },
        pushBranch: step('pushed'), dispatchReview: step('dispatched'),
        onVerificationFailed: step('failed'), onVerificationError: step('error'), onVerificationDeferred: step('deferred'),
        onError: (error) => { order.push(`threw ${String(error)}`); },
      });
      for (let turn = 0; pipeline.isInFlight('PAN-7335') && turn < 100; turn += 1) await Promise.resolve();
      expect(pipeline.isInFlight('PAN-7335')).toBe(false);
      return order;
    }
    const signalled = (outcome: object) => async (signal: () => void) => { signal(); await Promise.resolve(); return outcome; };

    it('starts the review before verification ends, and a pass starts no second one', async () => {
      expect(await run({ verify: signalled({ outcome: 'passed' }) })).toEqual(['early start', 'verified', 'settled']);
    });

    it('starts it after the pass when no early one covers the commit', async () => {
      expect(await run({ verify: async () => ({ outcome: 'passed' }), settled: false })).toEqual(['verified', 'settled', 'pushed', 'dispatched']);
    });

    it('stops the review at once when verification fails, before anything else', async () => {
      expect(await run({ verify: signalled({ outcome: 'failed', failedCheck: 'typecheck' }) })).toEqual(['early start', 'verified', 'stopped', 'failed']);
    });

    it('leaves the reviewer running when verification could not finish', async () => {
      expect(await run({ verify: signalled({ outcome: 'deferred', reason: 'container down' }) })).toEqual(['early start', 'verified', 'deferred']);
      expect(await run({ verify: signalled({ outcome: 'error', message: 'worker died' }) })).toEqual(['early start', 'verified', 'error']);
    });

    it('starts one review per commit when a new commit restarts verification', async () => {
      const verify = async (signal: () => void) => { signal(); signal(); return { outcome: 'passed' }; };
      expect((await run({ verify })).filter((name) => name === 'early start')).toHaveLength(2);
    });
  });
});
