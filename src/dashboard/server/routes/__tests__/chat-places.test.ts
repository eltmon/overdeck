/** PAN-7895: the routes of "People to allow". The auth helpers are mocked; the table is real, in a temporary home. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  credential: { kind: 'root-session' } as { kind: string } | null,
  refusal: vi.fn((): unknown => null),
  wake: vi.fn(),
}));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  rejectUnauthorizedDashboardRequest: mocks.refusal,
  rejectUnsafeDashboardMutationRequest: mocks.refusal,
  resolveRequestCredential: () => mocks.credential,
}));
vi.mock('../../services/needs-you-state.js', () => ({ wakeNeedsYouWatch: mocks.wake }));

import { offerPlace } from '../../../../lib/overdeck/chat-place-records.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { chatPlacesRouteLayer } from '../chat-places.js';

const LIST = '/api/anywhere/chat-places';
const DONE = '/api/anywhere/chat-places/done';
const TEAM = { provider: 'google-chat', workspaceId: '1001', place: 'AAAA' };
const oldHome = process.env.OVERDECK_HOME;
let home: string;

async function call(method: 'GET' | 'POST', path: string, body?: unknown) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(chatPlacesRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const web = HttpServerResponse.toWeb(response);
  return { status: web.status, cache: web.headers.get('cache-control'), json: await web.json() as Record<string, unknown> };
}
const places = async () => (await call('GET', LIST)).json['places'] as unknown[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7895-routes-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  mocks.credential = { kind: 'root-session' };
  mocks.refusal.mockReset().mockReturnValue(null);
  mocks.wake.mockReset();
  offerPlace({ provider: 'google-chat', installationId: '1001', place: 'AAAA', label: 'Team Secretname', done: false, now: Date.parse('2026-12-29T12:00:00.000Z') });
});
afterEach(() => {
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe('/api/anywhere/chat-places (PAN-7895)', () => {
  it('lists the open notices', async () => {
    expect(await call('GET', LIST)).toEqual({ status: 200, cache: 'no-store', json: { places: [{ ...TEAM, label: 'Team Secretname', offeredAt: '2026-12-29T12:00:00.000Z' }] } });
  });

  it('ends one and tells the pages; a second time is no error and no news', async () => {
    expect(await call('POST', DONE, TEAM)).toEqual({ status: 200, cache: 'no-store', json: { ok: true } });
    expect(mocks.wake.mock.calls).toEqual([['chatPlaces']]);
    expect(await places()).toEqual([]);
    expect((await call('POST', DONE, TEAM)).status).toBe(200);
    expect(mocks.wake).toHaveBeenCalledTimes(1);
  });

  it.each([['no JSON', 'nope'], ['null', null], ['another provider', { ...TEAM, provider: 'linear' }], ['no place', { provider: 'slack', workspaceId: 'T1' }]])('answers 400 for %s', async (_name, body) => {
    expect((await call('POST', DONE, body)).status).toBe(400);
    expect(await places()).toHaveLength(1);
  });

  it.each(['device', 'phone', 'token', 'machine', 'connector'])('refuses a %s, and ends nothing', async (kind) => {
    mocks.credential = { kind };
    for (const refused of [await call('GET', LIST), await call('POST', DONE, TEAM)]) {
      expect(refused).toMatchObject({ status: 403, cache: 'no-store' });
      expect(JSON.stringify(refused.json)).not.toContain('Secretname');
    }
    mocks.credential = { kind: 'root-session' };
    expect(await places()).toHaveLength(1);
  });

  it('refuses a request without a sign-in before anything else', async () => {
    mocks.refusal.mockReturnValue(HttpServerResponse.jsonUnsafe({ error: 'unauthorized' }, { status: 401 }));
    expect(await call('GET', LIST)).toEqual({ status: 401, cache: 'no-store', json: { error: 'unauthorized' } });
    expect((await call('POST', DONE, TEAM)).status).toBe(401);
  });
});
