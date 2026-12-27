/** PAN-7459: GET /api/metrics/role-context reads in the database worker and keeps the answer for 5 minutes. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runDashboardDbJob = vi.hoisted(() => vi.fn());
vi.mock('../../services/dashboard-db-task.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/dashboard-db-task.js')>()),
  runDashboardDbJob,
}));

const { metricsRouteLayer, _resetRoleContextForTests } = await import('../metrics.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  _resetRoleContextForTests();
  runDashboardDbJob.mockReset();
});
afterEach(() => { vi.useRealTimers(); });

async function get(): Promise<{ status: number; body: unknown }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/metrics/role-context'));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(metricsRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )) as Effect.Effect<{ status: number; body: unknown }>);
  return { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as { body?: Uint8Array }).body)) };
}

describe('GET /api/metrics/role-context', () => {
  it('answers from the worker and asks it again only after 5 minutes', async () => {
    const answer = { generatedAt: 'x', roles: [], advisor: [] };
    runDashboardDbJob.mockResolvedValue(answer);
    expect(await get()).toEqual({ status: 200, body: answer });
    vi.advanceTimersByTime(5 * 60_000 - 1);
    await get();
    expect(runDashboardDbJob).toHaveBeenCalledTimes(1);
    expect(runDashboardDbJob).toHaveBeenCalledWith('readRoleContext', expect.any(Number));
    vi.advanceTimersByTime(1);
    await get();
    expect(runDashboardDbJob).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    runDashboardDbJob.mockRejectedValueOnce(new Error('locked')).mockResolvedValue({ roles: [] });
    expect((await get()).status).toBe(500);
    expect((await get()).status).toBe(200);
  });
});
