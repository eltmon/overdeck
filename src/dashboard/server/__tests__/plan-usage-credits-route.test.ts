/**
 * PAN-6058 WI-13: POST /api/plan-usage/reset-credits/redeem. The coordinator
 * is mocked, so nothing here reaches a Codex app-server.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageSnapshot } from '@overdeck/contracts';

const credits = vi.hoisted(() => {
  class RedeemLoginError extends Error {}
  class RedeemTransportError extends Error {}
  return {
    RedeemLoginError,
    RedeemTransportError,
    redeemCodexResetCredit: vi.fn(async (_key: string) => ({ outcome: 'reset', message: 'Reset applied. Your Codex windows have cleared.' })),
  };
});
vi.mock('../services/plan-usage-reset-credits.js', () => credits);
const service = vi.hoisted(() => ({
  getPlanUsageSnapshot: vi.fn((): PlanUsageSnapshot | null => ({ generatedAt: 't', refreshMinutes: 5, claudePolling: true, providers: [] })),
  isPlanUsageFixtureMode: vi.fn(() => false),
  isPlanUsageServiceRunning: vi.fn(() => true),
  redactSnapshotEmails: (snapshot: PlanUsageSnapshot) => snapshot,
}));
vi.mock('../services/plan-usage-service.js', () => service);
const validateOrigin = vi.hoisted(() => vi.fn(() => ({ ok: true }) as { ok: boolean; error?: string }));
vi.mock('../routes/origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/origin-validation.js')>()),
  validateOrigin,
  hasInternalToken: () => false,
}));

const { planUsageCreditsRouteLayer } = await import('../routes/plan-usage-credits.js');

const KEY = '0f8fad5b-d9cb-469f-a165-70867728950e';

async function redeem(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/plan-usage/reset-credits/redeem', { method: 'POST', body: JSON.stringify(body) }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(planUsageCreditsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

afterEach(() => {
  vi.clearAllMocks();
  service.isPlanUsageFixtureMode.mockImplementation(() => false);
  service.isPlanUsageServiceRunning.mockImplementation(() => true);
  validateOrigin.mockImplementation(() => ({ ok: true }));
});

describe('POST /api/plan-usage/reset-credits/redeem', () => {
  it('redeems for codex:native and answers the outcome, message and snapshot', async () => {
    const { status, body } = await redeem({ accountKey: 'codex:native', idempotencyKey: KEY });
    expect(status).toBe(200);
    expect(credits.redeemCodexResetCredit).toHaveBeenCalledWith(KEY);
    expect(body).toMatchObject({ outcome: 'reset', message: 'Reset applied. Your Codex windows have cleared.', snapshot: { providers: [] } });
  });

  it('refuses a pool account and a key that is not a UUID', async () => {
    expect(await redeem({ accountKey: 'codex:pool:work.json', idempotencyKey: KEY })).toEqual({
      status: 400, body: { error: 'Overdeck redeems reset credits for the Codex sign-in only' },
    });
    expect((await redeem({ accountKey: 'claude:native', idempotencyKey: KEY })).status).toBe(400);
    expect((await redeem({ accountKey: 'codex:native', idempotencyKey: 'not-a-uuid' })).status).toBe(400);
    expect(credits.redeemCodexResetCredit).not.toHaveBeenCalled();
  });

  it('answers 409 when the Codex login changed', async () => {
    credits.redeemCodexResetCredit.mockRejectedValueOnce(new credits.RedeemLoginError('The Codex sign-in changed. Refresh before using a reset credit.'));
    expect(await redeem({ accountKey: 'codex:native', idempotencyKey: KEY })).toEqual({
      status: 409, body: { error: 'The Codex sign-in changed. Refresh before using a reset credit.' },
    });
  });

  it('answers 504 retryable when Codex did not answer', async () => {
    credits.redeemCodexResetCredit.mockRejectedValueOnce(new credits.RedeemTransportError('Codex did not answer'));
    const { status, body } = await redeem({ accountKey: 'codex:native', idempotencyKey: KEY });
    expect(status).toBe(504);
    expect(body).toEqual({ error: 'Codex did not answer. Retry uses the same request, so a second credit is never used.', retryable: true });
  });

  it('refuses on a peer dashboard and without a trusted Origin', async () => {
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    expect((await redeem({ accountKey: 'codex:native', idempotencyKey: KEY })).status).toBe(409);
    service.isPlanUsageServiceRunning.mockImplementation(() => true);
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Missing origin' }));
    expect((await redeem({ accountKey: 'codex:native', idempotencyKey: KEY })).status).toBe(403);
    expect(credits.redeemCodexResetCredit).not.toHaveBeenCalled();
  });

  it('answers in fixture mode on a dashboard where the service does not run', async () => {
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    service.isPlanUsageFixtureMode.mockImplementation(() => true);
    expect((await redeem({ accountKey: 'codex:native', idempotencyKey: KEY })).status).toBe(200);
  });
});
