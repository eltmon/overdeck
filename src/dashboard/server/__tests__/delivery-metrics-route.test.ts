/** PAN-6519: the delivery metrics routes (D-12 and the PRD's error answers). */
import { Option } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryMetricsResponse } from '@overdeck/contracts';

import { recordDeliveryFact } from '../../../lib/cloister/delivery-facts.js';
import { openDatabase, type SqliteDatabase } from '../../../lib/database/driver.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { ensureDeliveryFactsTableSync } from '../../../lib/overdeck/infra.js';
import { requiredScopeFor } from '../route-scopes.js';
import {
  _resetDashboardSessionTokenForTests,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
} from '../routes/dashboard-auth.js';
import {
  handleDeliveryMetricsRead,
  handleReviewActivity,
  type DeliveryMetricsRouteDeps,
  type ReviewActivityRouteDeps,
} from '../routes/delivery-metrics.js';

const READY: DeliveryMetricsResponse = {
  status: 'ready', projectKey: 'proj', days: 30, startMs: 0, endMs: 1, nowMs: 1,
  captureStartedAt: null, releaseVerification: false, truncated: false, unavailableSources: [], attempts: [],
};

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: unknown }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

function readDeps(overrides: Partial<DeliveryMetricsRouteDeps> = {}) {
  return {
    authorize: vi.fn(() => null),
    build: vi.fn(async (projectKey: string) => (projectKey === 'proj' ? READY : null)),
    ...overrides,
  };
}

/** Run `body` with an internal token configured, so the real dashboard guard refuses a request without a credential. */
async function withInternalToken<T>(body: () => Promise<T>): Promise<T> {
  const saved = process.env.OVERDECK_INTERNAL_TOKEN;
  process.env.OVERDECK_INTERNAL_TOKEN = 'delivery-metrics-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.OVERDECK_INTERNAL_TOKEN;
    else process.env.OVERDECK_INTERNAL_TOKEN = saved;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  }
}

function request(method: string, url: string, headers: Record<string, string> = {}) {
  return { method, url, headers, remoteAddress: Option.none() } as unknown as Parameters<typeof rejectUnauthorizedDashboardRequest>[0];
}

afterEach(() => vi.restoreAllMocks());

describe('GET /api/projects/:projectKey/delivery-metrics (PAN-6519)', () => {
  it('requires read:costs', () => {
    expect(requiredScopeFor('GET', '/api/projects/proj/delivery-metrics')).toBe('read:costs');
  });

  it('answers the builder response for a known project', async () => {
    const deps = readDeps();
    expect(await read(await handleDeliveryMetricsRead('proj', '30', deps))).toEqual({ status: 200, json: READY });
    expect(deps.build).toHaveBeenCalledWith('proj', 30);
  });

  it('refuses an invalid window and an unknown project', async () => {
    const deps = readDeps();
    expect(await read(await handleDeliveryMetricsRead('proj', '14', deps))).toEqual({ status: 400, json: { error: 'invalid-days' } });
    expect(await read(await handleDeliveryMetricsRead('proj', '30.0', deps))).toEqual({ status: 400, json: { error: 'invalid-days' } });
    expect(deps.build).not.toHaveBeenCalled();
    expect(await read(await handleDeliveryMetricsRead('nope', '7', deps))).toEqual({ status: 404, json: { error: 'unknown-project' } });
    expect(deps.build).toHaveBeenCalledWith('nope', 7);
  });

  it('accepts any key the registry holds, such as _internal', async () => {
    const deps = readDeps({ build: vi.fn(async (projectKey: string) => (projectKey === '_internal' ? { ...READY, projectKey } : null)) });
    expect((await handleDeliveryMetricsRead('_internal', '30', deps)).status).toBe(200);
  });

  it('answers 500 without logging the cause', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = readDeps({ build: vi.fn(async () => { throw new Error('SECRET cause body'); }) });
    expect(await read(await handleDeliveryMetricsRead('proj', '90', deps))).toEqual({ status: 500, json: { error: 'delivery-metrics-unavailable' } });
    expect(error.mock.calls).toEqual([['[delivery-metrics] read failed for proj']]);
  });

  it('refuses an unauthorized request before the builder runs', async () => {
    await withInternalToken(async () => {
      const deps = readDeps({ authorize: () => rejectUnauthorizedDashboardRequest(request('GET', '/api/projects/proj/delivery-metrics')) });
      const response = await handleDeliveryMetricsRead('proj', '30', deps);
      expect([401, 403]).toContain(response.status);
      expect(deps.build).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/projects/:projectKey/delivery-metrics/review-activity (PAN-6519)', () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-14T10:00:05.000Z'));
    db = openDatabase(':memory:');
    ensureDeliveryFactsTableSync(db);
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  const minuteRows = () => db.prepare("SELECT COUNT(*) AS n FROM delivery_facts WHERE kind = 'review-minute'").get<{ n: number }>()?.n ?? 0;

  function activityDeps(overrides: Partial<ReviewActivityRouteDeps> = {}) {
    return {
      authorize: vi.fn(() => null),
      projectExists: (key: string) => key === 'proj',
      projectOfIssue: (issueId: string) => (issueId.startsWith('PAN-') ? 'proj' : 'other'),
      record: vi.fn((issueId: string, at: number) => recordDeliveryFact({ issueId, kind: 'review-minute', actor: 'operator', at }, db)),
      now: () => Date.now(),
      ...overrides,
    };
  }

  it('requires approve', () => {
    expect(requiredScopeFor('POST', '/api/projects/proj/delivery-metrics/review-activity')).toBe('approve');
  });

  it('records the first post in a minute and not a second one', async () => {
    const deps = activityDeps();
    expect(await read(await handleReviewActivity('proj', { issueId: 'pan-1' }, deps))).toEqual({ status: 200, json: { recorded: true } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await read(await handleReviewActivity('proj', { issueId: 'PAN-1' }, deps))).toEqual({ status: 200, json: { recorded: false } });
    expect(minuteRows()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await read(await handleReviewActivity('proj', { issueId: 'PAN-1' }, deps))).toEqual({ status: 200, json: { recorded: true } });
    expect(minuteRows()).toBe(2);
  });

  it('refuses another project\'s issue, a bad body and an unknown project without writing', async () => {
    const deps = activityDeps();
    expect(await read(await handleReviewActivity('proj', { issueId: 'MIN-1' }, deps))).toEqual({ status: 404, json: { error: 'not-in-project' } });
    expect(await read(await handleReviewActivity('proj', { issueId: 'not an id' }, deps))).toEqual({ status: 400, json: { error: 'invalid-issue' } });
    expect(await read(await handleReviewActivity('proj', null, deps))).toEqual({ status: 400, json: { error: 'invalid-issue' } });
    expect(await read(await handleReviewActivity('nope', { issueId: 'PAN-1' }, deps))).toEqual({ status: 404, json: { error: 'unknown-project' } });
    expect(deps.record).not.toHaveBeenCalled();
    expect(minuteRows()).toBe(0);
  });

  it('refuses a request the mutation guard rejects before any write', async () => {
    await withInternalToken(async () => {
      const unsafe = request('POST', '/api/projects/proj/delivery-metrics/review-activity', { 'content-type': 'application/json' });
      const deps = activityDeps({ authorize: () => rejectUnsafeDashboardMutationRequest(unsafe) });
      const response = await handleReviewActivity('proj', { issueId: 'PAN-1' }, deps);
      expect([401, 403]).toContain(response.status);
      expect(deps.record).not.toHaveBeenCalled();
      expect(minuteRows()).toBe(0);
    });
  });
});
