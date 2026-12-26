/**
 * backfillUnknownOrderIssues (PAN-5599 WI-3): ask the tracker for every issue
 * of a ready/running book the issue cache does not hold, so a book whose
 * issues closed outside the closed window still reads as finished.
 */
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backfillUnknownOrderIssues, lookUpOrderIssues, type OrderIssueBackfillService } from '../../../../src/lib/orders/resolver.js';

const at = '2026-11-23T05:00:00.000Z';

function book(id: string, status: OrderBook['status'], issues: string[]): OrderBook {
  return {
    id,
    name: id,
    status,
    settings: { laneAConcurrency: 1, posture: 'open' },
    items: issues.map((issue, index) => ({
      issue,
      lane: 'A' as const,
      order: index + 1,
      prereqs: [],
      reVerify: false,
      addedAt: at,
      addedBy: 'operator',
    })),
    createdAt: at,
    updatedAt: at,
  };
}

function fakeService(overrides: Partial<OrderIssueBackfillService> = {}): OrderIssueBackfillService {
  return {
    isStarted: () => true,
    issueIds: () => new Set(['PAN-1']),
    hasPolledOnce: () => true,
    backfillIssues: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('backfillUnknownOrderIssues', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('backfills exactly the uncached issues of ready and running books', async () => {
    const backfillIssues = vi.fn(async () => {});
    const service = fakeService({ issueIds: () => new Set(['PAN-1']), backfillIssues });

    await backfillUnknownOrderIssues(
      [book('r', 'ready', ['PAN-1', 'PAN-2']), book('d', 'draft', ['PAN-3']), book('x', 'complete', ['PAN-4'])],
      { service },
    );

    expect(backfillIssues).toHaveBeenCalledTimes(1);
    expect(backfillIssues).toHaveBeenCalledWith(['PAN-2'], { lane: 'background' });
  });

  it('does nothing when the service is not started', async () => {
    const backfillIssues = vi.fn(async () => {});
    const service = fakeService({ isStarted: () => false, backfillIssues });

    await backfillUnknownOrderIssues([book('r', 'ready', ['PAN-2'])], { service });

    expect(backfillIssues).not.toHaveBeenCalled();
  });

  it('does nothing when the service holds no issues', async () => {
    const backfillIssues = vi.fn(async () => {});
    const service = fakeService({ issueIds: () => new Set(), backfillIssues });

    await backfillUnknownOrderIssues([book('r', 'ready', ['PAN-2'])], { service });

    expect(backfillIssues).not.toHaveBeenCalled();
  });

  it('returns after timeoutMs when a backfill never settles', async () => {
    const backfillIssues = vi.fn(() => new Promise<void>(() => {}));
    const service = fakeService({ issueIds: () => new Set(['PAN-1']), backfillIssues });

    const resultPromise = backfillUnknownOrderIssues([book('r', 'ready', ['PAN-1', 'PAN-2'])], {
      service,
      timeoutMs: 3000,
    });
    let settled = false;
    resultPromise.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(2999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await resultPromise;
    expect(settled).toBe(true);
  });

  it('a rejected backfill does not throw', async () => {
    const backfillIssues = vi.fn(async () => { throw new Error('tracker unreachable'); });
    const service = fakeService({ issueIds: () => new Set(['PAN-1']), backfillIssues });

    await expect(backfillUnknownOrderIssues([book('r', 'ready', ['PAN-2'])], { service })).resolves.toBeUndefined();
  });
});

describe('lookUpOrderIssues', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('looks up a named issue even on an empty cache', async () => {
    const backfillIssues = vi.fn(async () => {});
    const service = fakeService({ issueIds: () => new Set(), backfillIssues });

    await lookUpOrderIssues(['PAN-1'], { service });

    expect(backfillIssues).toHaveBeenCalledWith(['PAN-1'], { lane: 'background' });
  });

  it('skips an already-cached issue', async () => {
    const backfillIssues = vi.fn(async () => {});
    const service = fakeService({ issueIds: () => new Set(['PAN-1']), backfillIssues });

    await lookUpOrderIssues(['PAN-1'], { service });

    expect(backfillIssues).not.toHaveBeenCalled();
  });

  it('skips an issue canLookUp refuses (add-warnings.ac4)', async () => {
    const backfillIssues = vi.fn(async () => {});
    const service = fakeService({ issueIds: () => new Set(), backfillIssues });

    await lookUpOrderIssues(['PAN-1', 'GOTU-1'], { service, canLookUp: (id) => id === 'PAN-1' });

    expect(backfillIssues).toHaveBeenCalledTimes(1);
    expect(backfillIssues).toHaveBeenCalledWith(['PAN-1'], { lane: 'background' });
  });

  it('does nothing when the service has not started', async () => {
    const backfillIssues = vi.fn(async () => {});
    const service = fakeService({ isStarted: () => false, backfillIssues });

    await lookUpOrderIssues(['PAN-1'], { service });

    expect(backfillIssues).not.toHaveBeenCalled();
  });

  it('resolves after timeoutMs when a lookup never settles (add-warnings.ac3)', async () => {
    const backfillIssues = vi.fn(() => new Promise<void>(() => {}));
    const service = fakeService({ issueIds: () => new Set(), backfillIssues });

    const resultPromise = lookUpOrderIssues(['PAN-1'], { service, timeoutMs: 3000 });
    let settled = false;
    resultPromise.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(2999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await resultPromise;
    expect(settled).toBe(true);
  });
});
