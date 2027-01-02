/** PAN-8467 WI-3: who may use the trial routes, and what they answer inside a trial. The service is a stand-in. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LEFT = { kind: 'left', made: { conversations: { names: [], total: 0 }, files: { names: [], total: 0 } } };
const service = {
  state: vi.fn(async () => ({ kind: 'none' })),
  start: vi.fn(async (_parentUrl: string) => ({ kind: 'running', url: 'http://127.0.0.1:4001' })),
  end: vi.fn(async () => ({ ...LEFT, kind: 'ended' })),
  keep: vi.fn(async () => LEFT),
  delete: vi.fn(async () => ({ kind: 'none' })),
};
const askForTrialEnd = vi.fn(() => true);
let channel: unknown = null;
vi.mock('../../services/trial-service.js', () => ({ trialService: () => service }));
vi.mock('../../services/trial-self.js', () => ({ askForTrialEnd }));
vi.mock('../../channel-peer.js', () => ({ channelOfRequest: () => channel, channelOfIncoming: () => channel }));

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, MACHINE_TOKEN_SCOPES, PHONE_TOKEN_SCOPES } =
  await import('../../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../../lib/internal-token.js');
const { invalidateRemoteAccessConfig } = await import('../../../../lib/remote-access/config.js');
const { makeTrial } = await import('../../../../lib/trial/__tests__/trial-fixture.js');
const { _resetDashboardSessionTokenForTests, dashboardCsrfToken } = await import('../dashboard-auth.js');
const { trialRouteLayer } = await import('../trial.js');

const SESSION = 'trial-route-session-token-0123456789';
const INTERNAL = 'trial-route-internal-token-0123456789';
const KEY = 'd4'.repeat(32);
const ROUTES = [['GET', ''], ['POST', '/start'], ['POST', '/end'], ['POST', '/keep'], ['POST', '/delete']] as const;

let home: string;
const resetCredentials = () => {
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'trial-route-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', INTERNAL);
  vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', SESSION);
  vi.stubEnv('API_PORT', '3999');
  vi.stubEnv('OVERDECK_TRIAL', '');
  channel = null;
  vi.clearAllMocks();
  resetCredentials();
});
afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  vi.unstubAllEnvs();
  resetCredentials();
  rmSync(home, { recursive: true, force: true });
});

const person = (): Record<string, string> => ({
  cookie: `overdeck_session=${SESSION}`,
  'content-type': 'application/json',
  'x-overdeck-csrf-token': dashboardCsrfToken(),
  origin: 'http://localhost:3999',
});

async function call(method: string, path: string, headers: Record<string, string>, peer = '127.0.0.1') {
  const body = method === 'POST' ? '{}' : undefined;
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3999/api/trial${path}`, { method, headers, body }))
    .modify({ remoteAddress: Option.some(peer) });
  const response = HttpServerResponse.toWeb(await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(trialRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  ))));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function expectNothingHappened(): void {
  for (const door of Object.values(service)) expect(door).not.toHaveBeenCalled();
}

describe('the trial routes', () => {
  it('answer the person at this computer', async () => {
    expect(await call('GET', '', person())).toEqual({ status: 200, body: { kind: 'none' } });
    expect((await call('POST', '/start', person())).body).toEqual({ kind: 'running', url: 'http://127.0.0.1:4001' });
    expect(service.start).toHaveBeenCalledWith('http://localhost:3999');
    expect((await call('POST', '/end', person())).body).toMatchObject({ kind: 'ended' });
    expect((await call('POST', '/keep', person())).body).toEqual(LEFT);
    expect((await call('POST', '/delete', person())).body).toEqual({ kind: 'none' });
  });

  it('say why a change did not happen', async () => {
    service.start.mockRejectedValueOnce(new Error('The trial did not start. Nothing of yours was changed.'));
    expect(await call('POST', '/start', person())).toEqual({ status: 409, body: { error: 'The trial did not start. Nothing of yours was changed.' } });
  });

  it.each(ROUTES)('%s %s refuses a page of another computer', async (method, path) => {
    expect((await call(method, path, person(), '192.168.1.20')).status).toBe(403);
    expect((await call(method, path, { ...person(), 'x-forwarded-for': '192.168.1.20' })).status).toBe(403);
    expectNothingHappened();
  });

  it.each(ROUTES)('%s %s refuses a caller without a sign-in', async (method, path) => {
    expect((await call(method, path, { 'content-type': 'application/json' })).status).toBe(401);
    expectNothingHappened();
  });

  it.each(ROUTES)('%s %s refuses an access token, an agent, a phone and a linked machine', async (method, path) => {
    const bearer = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
    const other = await createAccessToken({ name: 'script', kind: 'token', scopes: ['admin'] });
    const agent = await createAccessToken({
      name: 'agent-pan-1', kind: 'token', scopes: ['operate'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'conversation',
    } as Parameters<typeof createAccessToken>[0]);
    for (const { token } of [other, agent]) expect((await call(method, path, bearer(token))).status).toBe(403);

    channel = { mode: 'link', remoteKeyHex: KEY, pairingId: null };
    const phone = await createAccessToken({ name: 'phone', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES], phoneKey: KEY, clientId: '5f0c9a52-6f0e-4b43-9d5e-0d3f3a5f8f11' } as Parameters<typeof createAccessToken>[0]);
    expect((await call(method, path, bearer(phone.token), 'link:d4')).status).toBe(403);
    const machine = await createAccessToken({
      name: 'machine', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'), machineKey: KEY, environmentId: 'env-laptop', access: 'operator',
    });
    expect((await call(method, path, { ...bearer(machine.token), 'x-overdeck-link-actor': 'operator' }, 'link:d4')).status).toBe(403);
    expectNothingHappened();
  });
});

describe('inside a trial', () => {
  let trial: ReturnType<typeof makeTrial>;
  // The name of its cookie is chosen when the process starts, so these calls use the other sign-in of the person.
  const trialPerson = () => ({ 'x-overdeck-internal-token': INTERNAL, 'content-type': 'application/json' });
  beforeEach(() => {
    trial = makeTrial();
    for (const [name, value] of Object.entries(trial.env)) vi.stubEnv(name, value);
    vi.stubEnv('API_PORT', '3999');
    resetCredentials();
  });
  afterEach(() => rmSync(trial.root, { recursive: true, force: true }));
  const INSIDE = { kind: 'inside', parentUrl: 'http://127.0.0.1:3010' };

  it('tells where it is, and asks the Overdeck that started it for the end', async () => {
    expect(await call('GET', '', trialPerson())).toEqual({ status: 200, body: INSIDE });
    expect(await call('POST', '/end', trialPerson())).toEqual({ status: 200, body: INSIDE });
    expect(askForTrialEnd).toHaveBeenCalledOnce();
    expectNothingHappened();
  });

  it('opens no trial in a trial', async () => {
    for (const path of ['/start', '/keep', '/delete']) expect((await call('POST', path, trialPerson())).body).toEqual(INSIDE);
    expectNothingHappened();
  });

  it('says so when nobody is there to end it', async () => {
    askForTrialEnd.mockReturnValueOnce(false);
    expect((await call('POST', '/end', trialPerson())).status).toBe(409);
  });
});
