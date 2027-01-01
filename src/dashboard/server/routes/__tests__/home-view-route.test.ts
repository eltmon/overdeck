/** PAN-8315 WI-1: `GET` and `PUT /api/home-view` with the real store and the real guard. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HomeViewState } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8315-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'home-view-internal');
vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', 'home-view-session');

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { HOME_VIEW_CHOICE_SETTING } = await import('../../../../lib/overdeck/home-view.js');
const { INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { DASHBOARD_CSRF_HEADER, DASHBOARD_SESSION_COOKIE, dashboardCsrfToken } = await import('../dashboard-auth.js');
const { setPageStatusWake } = await import('../../services/page-status-wake.js');
const { homeViewRouteLayer } = await import('../home-view.js');

const JSON_TYPE = { 'content-type': 'application/json' };
const INTERNAL = { ...JSON_TYPE, [INTERNAL_TOKEN_HEADER]: 'home-view-internal' };
const wake = vi.fn();

async function call(method: 'GET' | 'PUT', headers: Record<string, string> = {}, body?: string) {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/home-view', { method, headers, ...(body === undefined ? {} : { body }) }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(homeViewRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const web = HttpServerResponse.toWeb(response);
  return { status: web.status, json: await web.json() as HomeViewState & { error?: string } };
}

beforeEach(() => {
  wake.mockClear();
  setPageStatusWake(wake);
});
afterEach(() => { getOverdeckDatabase().prepare('DELETE FROM app_settings WHERE key = ?').run(HOME_VIEW_CHOICE_SETTING); });
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('/api/home-view', () => {
  it('gives the view, stores a choice with the time of the server, and tells the open pages', async () => {
    expect(await call('GET')).toEqual({ status: 200, json: { view: 'simple', choice: null, answered: false } });
    const before = Date.now();
    const put = await call('PUT', INTERNAL, '{"view":"everything"}');
    expect(put).toMatchObject({ status: 200, json: { view: 'everything', choice: { view: 'everything' } } });
    expect(Date.parse(put.json.choice!.at)).toBeGreaterThanOrEqual(before);
    expect(wake.mock.calls).toEqual([['homeView']]);
    expect((await call('GET')).json).toEqual(put.json);
  });

  it.each(['', 'null', '{}', '{"view":"other"}', '{'])('refuses the body %j', async (body) => {
    expect(await call('PUT', INTERNAL, body)).toEqual({ status: 400, json: { error: 'view must be "simple" or "everything"' } });
    expect(wake).not.toHaveBeenCalled();
    expect((await call('GET')).json.choice).toBeNull();
  });

  it('refuses a browser without the CSRF token', async () => {
    const browser = { ...JSON_TYPE, origin: 'http://localhost', host: 'localhost', cookie: `${DASHBOARD_SESSION_COOKIE}=home-view-session` };
    expect((await call('PUT', browser, '{"view":"everything"}')).status).toBe(403);
    expect((await call('GET')).json.choice).toBeNull();
    expect(dashboardCsrfToken()).not.toBe('');
    expect(browser).not.toHaveProperty(DASHBOARD_CSRF_HEADER);
  });
});
