/**
 * PAN-6519: delivery metrics in Work → Analytics — the fold.
 */
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryAttempt } from '@overdeck/contracts';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));
vi.mock('../../lib/selectors/projectOf', () => ({
  useProjectResolver: () => ({ issue: (id: string) => (id.startsWith('PAN-') ? 'overdeck' : undefined), conversation: () => undefined }),
}));

import { REVIEW_POST_TIMEOUT_MS, REVIEW_TICK_MS, ReviewActivityTracker, deriveDeliveryMetrics, isoWeek, nearestRank } from '../factory-metrics';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-14T00:00:00.000Z');
const WINDOW = { startMs: NOW - 30 * DAY, endMs: NOW, nowMs: NOW };

function attempt(issueId: string, over: Partial<DeliveryAttempt>): DeliveryAttempt {
  return {
    issueId,
    projectKey: issueId.startsWith('MIN-') ? 'myn' : 'overdeck',
    workflow: 'standard',
    environment: null,
    requestedAt: null,
    firstActivityAt: NOW - 5 * DAY,
    lastActivityAt: NOW - DAY,
    mergedAt: null,
    outcome: 'in-flight',
    firstVerdict: null,
    reviewRuns: 0,
    interventions: null,
    reviewMinutes: null,
    reopensAfterMerge: null,
    regressions: null,
    rollbacks: null,
    cost: { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 },
    ...over,
  };
}

const cost = (cashUsd: number, planUsd: number, unknownUsd: number, unpricedEvents = 0) => ({ cashUsd, planUsd, unknownUsd, unpricedEvents });

/** The worked example in features/dashboard-views.mdx uses these numbers. */
const FIXTURE: DeliveryAttempt[] = [
  // Verified, reopened once after its merge, observed.
  attempt('PAN-1', {
    outcome: 'verified', requestedAt: NOW - 20 * DAY, mergedAt: NOW - 15 * DAY, environment: 'production',
    firstVerdict: 'APPROVED', interventions: 0, reviewMinutes: 12, reopensAfterMerge: 1, regressions: 0, rollbacks: 0, cost: cost(4, 6, 0),
  }),
  // Verified after changes were requested, two interventions, unknown review effort, no release verification.
  attempt('PAN-2', {
    outcome: 'verified', requestedAt: NOW - 12 * DAY, mergedAt: NOW - 10 * DAY,
    firstVerdict: 'CHANGES_REQUESTED', interventions: 2, reopensAfterMerge: 0, cost: cost(2, 0, 1),
  }),
  // Verified, missing request timestamp, merged 3 days ago: still observing.
  attempt('PAN-3', {
    outcome: 'verified', mergedAt: NOW - 3 * DAY, firstVerdict: 'APPROVED', reviewMinutes: 5, cost: cost(0, 3, 0),
  }),
  attempt('PAN-4', { outcome: 'cancelled', workflow: 'unknown', cost: cost(1, 0, 0) }),
  attempt('PAN-5', { outcome: 'abandoned', workflow: 'unknown', cost: cost(0, 2, 0, 1) }),
  attempt('PAN-6', { outcome: 'closed-merge-not-found', workflow: 'unknown', cost: cost(0, 0, 0.5) }),
  // A duplicated row: ignored, the first PAN-1 row wins.
  attempt('pan-1', { outcome: 'abandoned', cost: cost(100, 100, 100) }),
  // Another project.
  attempt('MIN-1', {
    outcome: 'verified', workflow: 'unpinned', environment: 'staging', requestedAt: NOW - 30 * DAY, mergedAt: NOW - 8 * DAY,
    firstVerdict: 'APPROVED', interventions: 0, reviewMinutes: 20, reopensAfterMerge: 0, regressions: 1, rollbacks: 1, cost: cost(10, 0, 0),
  }),
  attempt('MIN-2', { workflow: 'unpinned', cost: cost(0, 1, 0) }),
];

describe('deriveDeliveryMetrics', () => {
  it('metrics applies the configured behavior', () => {
    const { totals, groups } = deriveDeliveryMetrics(FIXTURE, WINDOW);

    // Deduplication: 9 rows, 8 attempts.
    expect(totals.attempts).toBe(8);
    expect(totals).toMatchObject({
      verified: 4, mergedUnverified: 0, mergedReviewUnknown: 0, cancelled: 1, abandoned: 1, failed: 2, closedMergeNotFound: 1, inFlight: 1,
    });
    // Request → verified: 2, 5 and 22 days measured; PAN-3 has no request time.
    expect(totals.requestToVerificationMs).toEqual({ median: 5 * DAY, p90: 22 * DAY, measured: 3, missingTimestamp: 1 });
    expect(totals.reviewMinutes).toEqual({ total: 37, medianPerVerified: 12, unknownEffort: 5 });
    expect(totals.firstPassRate).toBe(0.75);
    expect(totals.interventionFreeRate).toBeCloseTo(2 / 3);
    expect(totals.interventionsUnknown).toBe(1);
    // PAN-3 merged 3 days ago and is still observing; PAN-2's unknown release counts are skipped, not zero.
    expect(totals.sevenDay).toEqual({ observed: 3, observing: 1, regressions: 1, reopens: 1, rollbacks: 1, notMeasured: 0 });
    expect(totals.cost).toEqual({
      cashUsd: 17, planUsd: 12, unknownUsd: 1.5, unpricedEvents: 1,
      perVerified: { cashUsd: 4.25, planUsd: 3, unknownUsd: 0.375 },
    });

    // Project isolation: each project group holds only its own issues.
    expect(groups.project.map((group) => [group.key, group.aggregate.issueIds])).toEqual([
      ['myn', ['MIN-1', 'MIN-2']],
      ['overdeck', ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5', 'PAN-6']],
    ]);
    expect(groups.project[1].aggregate.cost.cashUsd).toBe(7);

    // No division by zero: a group without a verified outcome has no per-verified cost or rates.
    const unknownWorkflow = groups.workflow.find((group) => group.key === 'unknown')!;
    expect(unknownWorkflow.aggregate).toMatchObject({ attempts: 3, verified: 0, failed: 2, firstPassRate: null, interventionFreeRate: null });
    expect(unknownWorkflow.aggregate.cost.perVerified).toBeNull();
    expect(unknownWorkflow.aggregate.requestToVerificationMs).toEqual({ median: null, p90: null, measured: 0, missingTimestamp: 0 });
    expect(unknownWorkflow.aggregate.sevenDay).toEqual({ observed: 0, observing: 0, regressions: null, reopens: null, rollbacks: null, notMeasured: 0 });

    // No NaN or Infinity anywhere in the result.
    const numbers: number[] = [];
    JSON.stringify({ totals, groups }, (_key, value: unknown) => {
      if (typeof value === 'number') numbers.push(value);
      return value;
    });
    expect(numbers.length).toBeGreaterThan(0);
    expect(numbers.every(Number.isFinite)).toBe(true);

    expect(unknownWorkflow.aggregate.reviewMinutes.total).toBeNull();
    expect(groups.environment.map((group) => group.label)).toEqual(['Not deployed', 'production', 'staging']);
    expect(groups.cohort.map((group) => group.label)).toEqual(['2026-W46', '2026-W48', '2026-W49', 'Unknown']);
  });

  it('uses nearest rank and ISO weeks', () => {
    expect(nearestRank([], 0.5)).toBeNull();
    expect(nearestRank([3, 1, 2, 4], 0.5)).toBe(2);
    expect(nearestRank([3, 1, 2, 4], 0.9)).toBe(4);
    expect(isoWeek(Date.parse('2026-01-01T00:00:00Z'))).toBe('2026-W01');
    expect(isoWeek(Date.parse('2027-01-01T00:00:00Z'))).toBe('2026-W53');
  });
});

describe('ReviewActivityTracker', () => {
  const URL = '/api/projects/overdeck/delivery-metrics/review-activity';
  let fetchMock: ReturnType<typeof vi.fn>;
  let hasFocus: ReturnType<typeof vi.spyOn>;
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ recorded: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mount(experimental: boolean) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryDefaults(['settings', 'experimental-features'], { staleTime: Infinity });
    client.setQueryData(['settings', 'experimental-features'], experimental);
    render(createElement(QueryClientProvider, { client }, createElement(ReviewActivityTracker, { issueId: 'PAN-1' })));
  }

  const posts = () => fetchMock.mock.calls.filter(([url]) => url === URL).length;

  /** One active minute: input, then the tick. */
  async function activeTick() {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      await vi.advanceTimersByTimeAsync(REVIEW_TICK_MS);
    });
  }

  it('metrics preserves state on refusal or retry', async () => {
    // Refusal: a 403 stops posting for this mount.
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    mount(true);
    await activeTick();
    expect(posts()).toBe(1);
    for (let index = 0; index < 3; index += 1) await activeTick();
    expect(posts()).toBe(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ issueId: 'PAN-1' }) });
    cleanup();

    // Retry: after a network error the next active tick sends again, and only its own minute.
    fetchMock.mockClear();
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    mount(true);
    await activeTick();
    await activeTick();
    expect(posts()).toBe(2);
    cleanup();

    // Inactive: hidden, unfocused or no recent input sends nothing.
    fetchMock.mockClear();
    mount(true);
    visibility = 'hidden';
    await activeTick();
    visibility = 'visible';
    hasFocus.mockReturnValue(false);
    await activeTick();
    hasFocus.mockReturnValue(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_TICK_MS); });
    expect(posts()).toBe(0);
    cleanup();

    // Control: with Experimental features off, five ticks send nothing.
    fetchMock.mockClear();
    mount(false);
    for (let index = 0; index < 5; index += 1) await activeTick();
    expect(posts()).toBe(0);
  });

  it('aborts a hung POST so the next active minute is sent', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signals.push(init.signal as AbortSignal);
      (init.signal as AbortSignal).addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    mount(true);
    await activeTick();
    expect(posts()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POST_TIMEOUT_MS); });
    expect(signals[0].aborted).toBe(true);
    await activeTick();
    expect(posts()).toBe(2);
  });
});
