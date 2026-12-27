/** PAN-7324: who may read the drift of plan homes, and that only a person repairs one. The real dashboard auth; the repair is a fake. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const service = vi.hoisted(() => ({ planHomeDriftSnapshot: vi.fn(), repairPlanHome: vi.fn() }));
vi.mock('../services/plan-home-drift-service.js', () => service);

const INTERNAL_TOKEN = 'plan-homes-internal-token-0123';
const SESSION_TOKEN = 'plan-homes-session-token-0123';
const ENV_KEYS = ['HOME', 'OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_DASHBOARD_SESSION_TOKEN', 'API_PORT', 'PORT', 'HOST'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const JSON_TYPE = { 'content-type': 'application/json' };
const SESSION = { ...JSON_TYPE, cookie: `overdeck_session=${SESSION_TOKEN}` };
const REPAIR = '/api/plan-homes/demo/repair';
const DONE = { repaired: true, why: null, details: null };
const REFUSED = { repaired: false, why: 'the same entry was changed in two places', details: 'x conflicts' };
const DRIFT = { homes: [{ project: 'demo', name: 'Demo', branch: 'main', upstream: 'origin/main', place: 'GitHub', commits: 21, since: '2026-12-20T12:00:00.000Z', onlyOrder: true, why: null, details: null }] };

async function loadModules() {
  return {
    tokens: await import('../../../lib/access-tokens.js'),
    internal: await import('../../../lib/internal-token.js'),
    auth: await import('../routes/dashboard-auth.js'),
    routes: await import('../routes/plan-homes.js'),
    scopes: await import('../route-scopes.js'),
  };
}
let home: string;
let m: Awaited<ReturnType<typeof loadModules>>;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'plan-homes-routes-'));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, { HOME: home, OVERDECK_INTERNAL_TOKEN: INTERNAL_TOKEN, OVERDECK_DASHBOARD_SESSION_TOKEN: SESSION_TOKEN, API_PORT: '3999' });
  m = await loadModules();
  m.internal._resetInternalTokenCacheForTests();
  m.auth._resetDashboardSessionTokenForTests();
  m.tokens._resetAccessTokensForTests();
}, 30_000);
afterAll(async () => {
  await m.tokens._settleAccessTokenWritesForTests();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  m.internal._resetInternalTokenCacheForTests();
  m.auth._resetDashboardSessionTokenForTests();
  m.tokens._resetAccessTokensForTests();
  await rm(home, { recursive: true, force: true });
});
beforeEach(() => {
  service.planHomeDriftSnapshot.mockReset().mockReturnValue(DRIFT);
  service.repairPlanHome.mockReset().mockResolvedValue(DONE);
});

async function call(method: 'GET' | 'POST', path: string, headers: Record<string, string>) {
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3999${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) }))
    .modify({ remoteAddress: Option.some('127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(m.routes.planHomesRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) as unknown };
}
const bearer = async (options: Parameters<typeof m.tokens.createAccessToken>[0]) =>
  ({ ...JSON_TYPE, authorization: `Bearer ${(await m.tokens.createAccessToken(options)).token}` });
const person = () => ({ ...SESSION, 'x-overdeck-csrf-token': m.auth.dashboardCsrfToken() });

describe('GET /api/plan-homes/drift', () => {
  it('serves what the last look found to whoever may read the state', async () => {
    expect(m.scopes.requiredScopeFor('GET', '/api/plan-homes/drift')).toBe('read:state');
    expect(await call('GET', '/api/plan-homes/drift', await bearer({ name: 'phone', scopes: ['read:state'], kind: 'device' }))).toEqual({ status: 200, json: DRIFT });
  });
});

describe('POST /api/plan-homes/:project/repair', () => {
  it('repairs for the operator\'s own session and for a paired device that may approve', async () => {
    expect(m.scopes.requiredScopeFor('POST', REPAIR)).toBe('approve');
    expect(await call('POST', REPAIR, person())).toEqual({ status: 200, json: DONE });
    expect(await call('POST', REPAIR, { ...await bearer({ name: 'tablet', scopes: ['approve'], kind: 'device' }), 'x-overdeck-csrf-token': m.auth.dashboardCsrfToken() })).toMatchObject({ status: 200 });
    expect(service.repairPlanHome.mock.calls).toEqual([['demo'], ['demo']]);
  });

  it('answers 403 to an agent\'s token, a CLI token and the internal token', async () => {
    for (const scopes of [['read:state', 'tell'], ['approve']] as const) {
      const agent = await bearer({ name: 'agent', scopes: [...scopes], kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
      expect(await call('POST', REPAIR, agent)).toMatchObject({ status: 403 });
    }
    const cli = await bearer({ name: 'cli', scopes: ['admin'], kind: 'token' });
    expect(await call('POST', REPAIR, cli)).toMatchObject({ status: 403, json: { error: 'person-only' } });
    expect(await call('POST', REPAIR, { ...JSON_TYPE, 'x-overdeck-internal-token': INTERNAL_TOKEN })).toMatchObject({ status: 403, json: { error: 'person-only' } });
    expect(await call('POST', REPAIR, SESSION)).toMatchObject({ status: 403, json: { error: 'Invalid CSRF token' } });
    expect(service.repairPlanHome).not.toHaveBeenCalled();
  });

  it('answers 403 to a paired device that may only read', async () => {
    const reader = { ...await bearer({ name: 'reader', scopes: ['read:state'], kind: 'device' }), 'x-overdeck-csrf-token': m.auth.dashboardCsrfToken() };
    expect(await call('POST', REPAIR, reader)).toMatchObject({ status: 403 });
    expect(service.repairPlanHome).not.toHaveBeenCalled();
  });

  it('passes a refusal on as an answer, and answers 404 for an unknown project', async () => {
    service.repairPlanHome.mockResolvedValueOnce(REFUSED).mockResolvedValueOnce(null);
    expect(await call('POST', REPAIR, person())).toEqual({ status: 200, json: REFUSED });
    expect(await call('POST', REPAIR, person())).toEqual({ status: 404, json: { error: 'unknown-project' } });
  });
});
