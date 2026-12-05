/**
 * PAN-6058: plan-usage account action routes (switch, …).
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageAccount, PlanUsageSnapshot } from '@overdeck/contracts';
import type { PoolSnapshot } from '../../../lib/cliproxy-pool.js';

const service = vi.hoisted(() => ({
  getPlanUsageSnapshot: vi.fn<() => PlanUsageSnapshot | null>(),
  isPlanUsageFixtureMode: vi.fn(() => false),
  isPlanUsageServiceRunning: vi.fn(() => true),
  publishPlanUsageOverride: vi.fn((snapshot: PlanUsageSnapshot) => snapshot),
  redactSnapshotEmails: (snapshot: PlanUsageSnapshot) => snapshot,
  refreshPoolNow: vi.fn<() => Promise<PlanUsageSnapshot | null>>(),
}));
vi.mock('../services/plan-usage-service.js', () => service);
const preferred = vi.hoisted(() => ({ savePreferredAccount: vi.fn(async () => undefined) }));
vi.mock('../../../lib/plan-usage/preferred-accounts.js', () => preferred);
const routing = vi.hoisted(() => ({ getPoolSnapshot: vi.fn<() => PoolSnapshot | null>() }));
vi.mock('../../../lib/cliproxy-routing.js', () => routing);
const affected = vi.hoisted(() => ({ affectedConversations: vi.fn(async () => [{ name: 'conv-a', title: 'A', busy: false }]) }));
vi.mock('../services/plan-usage-affected.js', () => affected);
const validateOrigin = vi.hoisted(() => vi.fn(() => ({ ok: true }) as { ok: boolean; error?: string }));
const hasInternalToken = vi.hoisted(() => vi.fn(() => false));
vi.mock('../routes/origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/origin-validation.js')>()),
  validateOrigin,
  hasInternalToken,
}));

const { planUsageAccountsRouteLayer } = await import('../routes/plan-usage-accounts.js');
const { maskEmails } = await import('../services/plan-usage-redact.js');

const EMAIL_FILE = 'codex-dana@example.com-plus.json';
const MASKED = maskEmails(`codex:pool:${EMAIL_FILE}`);

function account(key: string, over: Partial<PlanUsageAccount> = {}): PlanUsageAccount {
  return {
    key, provider: key.split(':')[0]!, label: key, email: null, isNative: !key.includes(':pool:'), plan: null,
    status: 'ok', error: null, stale: false, source: 'pool', checkedAt: null, lastGoodAt: null, windows: [],
    credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false, ...over,
  };
}

function snapshot(): PlanUsageSnapshot {
  return {
    generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true,
    providers: [
      {
        id: 'claude', name: 'Claude', plan: null, planLong: null, manageUsageUrl: null,
        activeAccountKey: 'claude:native', preferredAccountKey: null,
        accounts: [account('claude:native'), account('claude:pool:alt.json')],
      },
      {
        id: 'codex', name: 'Codex', plan: null, planLong: null, manageUsageUrl: null,
        activeAccountKey: 'codex:native', preferredAccountKey: null,
        accounts: [
          account('codex:native', { routingRank: 1 }),
          account('codex:pool:work.json', { routingRank: 2 }),
          account(MASKED, { routingRank: 3 }),
          account('codex:pool:off.json', { status: 'unavailable', error: 'Disabled in CLIProxy' }),
        ],
      },
    ],
  };
}

const POOL: PoolSnapshot = {
  checkedAt: '2026-12-05T12:00:00.000Z', managementAvailable: true,
  accounts: [['codex', 'work.json'], ['codex', EMAIL_FILE], ['codex', 'off.json'], ['claude', 'alt.json']].map(([provider, name]) => ({
    name: name!, authIndex: name!, provider: provider!, email: null, plan: null, disabled: name === 'off.json', priority: null,
    windows: [], weeklyResetsAt: null, exhausted: false, usage: null, error: null, usageRead: true,
  })),
};

async function post<T = Record<string, unknown>>(path: string, body: unknown): Promise<{ status: number; body: T }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body) }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(planUsageAccountsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as T };
}

beforeEach(() => {
  service.getPlanUsageSnapshot.mockReturnValue(snapshot());
  service.refreshPoolNow.mockResolvedValue(snapshot());
  routing.getPoolSnapshot.mockReturnValue(POOL);
});

afterEach(() => {
  vi.clearAllMocks();
  service.isPlanUsageFixtureMode.mockImplementation(() => false);
  service.isPlanUsageServiceRunning.mockImplementation(() => true);
  validateOrigin.mockImplementation(() => ({ ok: true }));
  hasInternalToken.mockImplementation(() => false);
});

describe('POST /api/plan-usage/accounts/switch', () => {
  it('pins a pool account by its unmasked key, re-reads the pool and lists conversations on the old account', async () => {
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).toHaveBeenCalledWith('codex', 'codex:pool:work.json');
    expect(service.refreshPoolNow).toHaveBeenCalledOnce();
    expect(affected.affectedConversations).toHaveBeenCalledWith('codex', 'pool');
    expect(body).toMatchObject({ changed: true, stillOnOld: [{ name: 'conv-a', busy: false }], note: null });
  });

  it('resolves a masked email key to the real pool file name', async () => {
    expect(MASKED).not.toContain('@');
    const { status } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: MASKED });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).toHaveBeenCalledWith('codex', `codex:pool:${EMAIL_FILE}`);
  });

  it('refuses an account that cannot take traffic', async () => {
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:off.json' });
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Disabled in CLIProxy' });
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown account and 409 when the pool no longer lists it', async () => {
    expect((await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:nope.json' })).status).toBe(404);
    routing.getPoolSnapshot.mockReturnValue({ ...POOL, accounts: [] });
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Account list changed; refresh and try again' });
  });

  it('saves null for Claude native, codex:native for Codex native, and null for automatic order', async () => {
    await post('/api/plan-usage/accounts/switch', { provider: 'claude', accountKey: 'claude:native' });
    expect(preferred.savePreferredAccount).toHaveBeenLastCalledWith('claude', null);
    await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:native' });
    expect(preferred.savePreferredAccount).toHaveBeenLastCalledWith('codex', 'codex:native');
    await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: null });
    expect(preferred.savePreferredAccount).toHaveBeenLastCalledWith('codex', null);
  });

  it('adds the CLIProxy note for a Claude pool pin', async () => {
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'claude', accountKey: 'claude:pool:alt.json' });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).toHaveBeenCalledWith('claude', 'claude:pool:alt.json');
    expect(body.note).toContain('other CLIProxy clients');
  });

  it('answers unchanged when the account is already active and pinned', async () => {
    const pinned = snapshot();
    pinned.providers[1] = { ...pinned.providers[1]!, activeAccountKey: 'codex:pool:work.json', preferredAccountKey: 'codex:pool:work.json' };
    service.getPlanUsageSnapshot.mockReturnValue(pinned);
    const { body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(body.changed).toBe(false);
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });

  it('in fixture mode publishes an override and touches nothing real', async () => {
    service.isPlanUsageFixtureMode.mockImplementation(() => true);
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    const { status, body } = await post<{ snapshot: PlanUsageSnapshot }>('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
    expect(service.refreshPoolNow).not.toHaveBeenCalled();
    expect(affected.affectedConversations).not.toHaveBeenCalled();
    const codex = body.snapshot.providers[1]!;
    expect(codex).toMatchObject({ activeAccountKey: 'codex:pool:work.json', preferredAccountKey: 'codex:pool:work.json' });
    expect(codex.accounts.map((a) => [a.key, a.routingRank]).slice(0, 2)).toEqual([['codex:native', 2], ['codex:pool:work.json', 1]]);
  });

  it('refuses a missing Origin without the internal token, and a bad body', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Missing origin' }));
    expect((await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: null })).status).toBe(403);
    validateOrigin.mockImplementation(() => ({ ok: true }));
    expect((await post('/api/plan-usage/accounts/switch', { provider: 'gemini', accountKey: null })).status).toBe(400);
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });

  it('refuses on a peer dashboard (service not running, no fixture)', async () => {
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: null });
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Plan usage runs on the primary dashboard only' });
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });
});
