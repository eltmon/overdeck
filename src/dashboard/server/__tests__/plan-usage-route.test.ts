/**
 * PAN-6054: GET /api/plan-usage and POST /api/plan-usage/refresh.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageSnapshot } from '@overdeck/contracts';

const service = vi.hoisted(() => ({
  getPlanUsageSnapshot: vi.fn<() => PlanUsageSnapshot | null>(),
  getPlanUsageAccountEmails: vi.fn<() => Record<string, string | null>>(),
  notePlanUsageInterest: vi.fn(),
  refreshPlanUsage: vi.fn<(opts: { manual: boolean }) => Promise<PlanUsageSnapshot | null>>(),
  redactSnapshotEmails: (snapshot: PlanUsageSnapshot): PlanUsageSnapshot => ({
    ...snapshot,
    providers: snapshot.providers.map((p) => ({ ...p, accounts: p.accounts.map((a) => ({ ...a, email: null })) })),
  }),
}));
vi.mock('../services/plan-usage-service.js', () => service);
// PAN-6058: the refresh route starts a Codex reset-credits read and does not wait for it.
const resetCredits = vi.hoisted(() => ({
  CODEX_RESET_CREDITS_MAX_AGE_MS: 300_000,
  refreshCodexResetCredits: vi.fn<(opts: { maxAgeMs: number }) => Promise<void>>(async () => undefined),
}));
vi.mock('../services/plan-usage-reset-credits.js', () => resetCredits);
const validateOrigin = vi.hoisted(() => vi.fn(() => ({ ok: true }) as { ok: boolean; error?: string }));
const hasInternalToken = vi.hoisted(() => vi.fn(() => false));
vi.mock('../routes/origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/origin-validation.js')>()),
  validateOrigin,
  hasInternalToken,
}));

const { planUsageRouteLayer } = await import('../routes/plan-usage.js');

const SNAPSHOT: PlanUsageSnapshot = {
  generatedAt: '2026-12-05T12:00:00.000Z',
  refreshMinutes: 5,
  claudePolling: true,
  providers: [{
    id: 'claude', name: 'Claude', plan: 'Max 20x', planLong: 'Claude Max 20x',
    manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native', preferredAccountKey: null,
    accounts: [{
      key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: 'someone@example.com',
      isNative: true, plan: 'Max 20x', status: 'ok', error: null, stale: false, source: 'oauth',
      checkedAt: '2026-12-05T11:59:00.000Z', lastGoodAt: '2026-12-05T11:59:00.000Z',
      windows: [], credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false,
    }],
  }],
};

async function call<T = PlanUsageSnapshot>(method: 'GET' | 'POST', path: string): Promise<{ status: number; body: T }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(planUsageRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as T };
}

afterEach(() => {
  vi.clearAllMocks();
  validateOrigin.mockImplementation(() => ({ ok: true }));
  hasInternalToken.mockImplementation(() => false);
});

describe('plan-usage routes (PAN-6054)', () => {
  it('GET returns the snapshot with emails redacted and records interest', async () => {
    service.getPlanUsageSnapshot.mockReturnValue(SNAPSHOT);
    const { status, body } = await call('GET', '/api/plan-usage');
    expect(status).toBe(200);
    expect(service.notePlanUsageInterest).toHaveBeenCalledOnce();
    expect(body.providers[0]!.accounts[0]!.email).toBeNull();
    expect(body.providers[0]!.accounts[0]!.key).toBe('claude:native');
  });

  it('GET with passive=1 answers the snapshot without recording interest (PAN-6058)', async () => {
    service.getPlanUsageSnapshot.mockReturnValue(SNAPSHOT);
    const { status, body } = await call('GET', '/api/plan-usage?passive=1');
    expect(status).toBe(200);
    expect(body.providers[0]!.accounts[0]!.key).toBe('claude:native');
    expect(service.notePlanUsageInterest).not.toHaveBeenCalled();
  });

  it('GET before the service publishes answers 200 with no providers', async () => {
    service.getPlanUsageSnapshot.mockReturnValue(null);
    const { status, body } = await call('GET', '/api/plan-usage');
    expect(status).toBe(200);
    expect(body).toMatchObject({ refreshMinutes: 5, claudePolling: true, providers: [] });
  });

  it('POST refresh calls refreshPlanUsage({ manual: true }) and returns the snapshot', async () => {
    service.refreshPlanUsage.mockResolvedValue(SNAPSHOT);
    const { status, body } = await call('POST', '/api/plan-usage/refresh');
    expect(status).toBe(200);
    expect(service.refreshPlanUsage).toHaveBeenCalledWith({ manual: true });
    expect(service.notePlanUsageInterest).toHaveBeenCalledOnce();
    expect(body.providers[0]!.accounts[0]!.email).toBeNull();
  });

  it('POST refresh with opened=1 accepts what was read in the last 5 minutes (PAN-7177)', async () => {
    service.refreshPlanUsage.mockResolvedValue(SNAPSHOT);
    const { status } = await call('POST', '/api/plan-usage/refresh?opened=1');
    expect(status).toBe(200);
    expect(service.refreshPlanUsage).toHaveBeenCalledWith({ manual: true, minAgeMs: 300_000 });
  });

  it('POST refresh starts a reset-credits read and answers while it is still pending (PAN-6058)', async () => {
    resetCredits.refreshCodexResetCredits.mockImplementation(() => new Promise<void>(() => {}));
    service.refreshPlanUsage.mockResolvedValue(SNAPSHOT);
    const { status } = await call('POST', '/api/plan-usage/refresh');
    expect(status).toBe(200);
    expect(resetCredits.refreshCodexResetCredits).toHaveBeenCalledWith({ maxAgeMs: 300_000 });
  });

  it('POST refresh from an untrusted origin is refused without refreshing', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Origin not allowed' }));
    const { status } = await call('POST', '/api/plan-usage/refresh');
    expect(status).toBe(403);
    expect(service.refreshPlanUsage).not.toHaveBeenCalled();
    expect(resetCredits.refreshCodexResetCredits).not.toHaveBeenCalled();
  });

  it('POST refresh from the CLI (internal token, no Origin) is accepted', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Missing origin' }));
    hasInternalToken.mockImplementation(() => true);
    service.refreshPlanUsage.mockResolvedValue(SNAPSHOT);
    const { status } = await call('POST', '/api/plan-usage/refresh');
    expect(status).toBe(200);
    expect(service.refreshPlanUsage).toHaveBeenCalledWith({ manual: true });
  });

  it('GET emails returns the account emails by redacted key', async () => {
    service.getPlanUsageAccountEmails.mockReturnValue({ 'claude:native': 'someone@example.com' });
    const { status, body } = await call<{ emails: Record<string, string | null> }>('GET', '/api/plan-usage/emails');
    expect(status).toBe(200);
    expect(body.emails).toEqual({ 'claude:native': 'someone@example.com' });
  });
});
