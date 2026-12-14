/** PAN-6519: the delivery metrics routes (D-12 and the PRD's error answers). */
import { Option } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryMetricsResponse } from '@overdeck/contracts';

import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { requiredScopeFor } from '../route-scopes.js';
import { _resetDashboardSessionTokenForTests, rejectUnauthorizedDashboardRequest } from '../routes/dashboard-auth.js';
import { handleDeliveryMetricsRead, type DeliveryMetricsRouteDeps } from '../routes/delivery-metrics.js';

const READY: DeliveryMetricsResponse = {
  status: 'ready', projectKey: 'proj', days: 30, startMs: 0, endMs: 1, nowMs: 1,
  captureStartedAt: null, releaseVerification: false, truncated: false, attempts: [],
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
    expect(await read(await handleDeliveryMetricsRead('../x', '7', deps))).toEqual({ status: 404, json: { error: 'unknown-project' } });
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
