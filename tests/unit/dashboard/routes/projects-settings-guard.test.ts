/**
 * PAN-5688 WI-5: the project auto-merge-default and swarm-policy POST routes
 * run the dashboard mutation guard (auth, JSON Content-Type, and for cookie
 * sessions a trusted Origin and the CSRF token) before they write
 * projects.yaml. The real guard runs here; only the project registry is mocked.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetInternalTokenCacheForTests } from '../../../../src/lib/internal-token.js';
import { getOverdeckHome } from '../../../../src/lib/paths.js';
import {
  DASHBOARD_CSRF_HEADER,
  DASHBOARD_SESSION_COOKIE,
  _resetDashboardSessionTokenForTests,
} from '../../../../src/dashboard/server/routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../../../../src/dashboard/server/routes/origin-validation.js';

const projectMocks = vi.hoisted(() => ({
  getProjectSync: vi.fn(),
  setProjectAutoMergeDefault: vi.fn(),
  setProjectSwarmPolicy: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/lib/projects.js')>(
    '../../../../src/lib/projects.js',
  );
  return {
    ...actual,
    getProjectSync: projectMocks.getProjectSync,
    setProjectAutoMergeDefault: projectMocks.setProjectAutoMergeDefault,
    setProjectSwarmPolicy: projectMocks.setProjectSwarmPolicy,
  };
});

import { projectsRouteLayer } from '../../../../src/dashboard/server/routes/projects.js';

async function routeResponse(path: string, init: RequestInit = {}) {
  const request = HttpServerRequest.fromWeb(new Request(`http://overdeck.localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(projectsRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '';
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
}

const cookieSession = {
  cookie: `${DASHBOARD_SESSION_COOKIE}=test-session-token`,
  origin: 'https://overdeck.localhost',
  'content-type': 'application/json',
};

const routes = [
  {
    name: 'auto-merge-default',
    path: '/api/projects/demo/auto-merge-default',
    body: { value: 'hold' },
    setter: () => projectMocks.setProjectAutoMergeDefault,
    expectedArgs: ['demo', 'hold'],
  },
  {
    name: 'swarm-policy',
    path: '/api/projects/demo/swarm-policy',
    body: { value: { mode: 'auto' } },
    setter: () => projectMocks.setProjectSwarmPolicy,
    expectedArgs: ['demo', { mode: 'auto' }],
  },
] as const;

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-internal-token';
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'test-session-token';
  process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = 'test-csrf-token';
  process.env.DASHBOARD_URL = 'https://overdeck.localhost';
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  projectMocks.getProjectSync.mockReset();
  projectMocks.getProjectSync.mockImplementation((key: string) => (key === 'demo' ? { name: 'Demo', path: '/tmp/demo' } : undefined));
  projectMocks.setProjectAutoMergeDefault.mockReset();
  projectMocks.setProjectAutoMergeDefault.mockResolvedValue(undefined);
  projectMocks.setProjectSwarmPolicy.mockReset();
  projectMocks.setProjectSwarmPolicy.mockResolvedValue(undefined);
});

afterEach(() => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
  delete process.env.DASHBOARD_URL;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

describe.each(routes)('POST $name mutation guard (PAN-5688)', (route) => {
  it('rejects a cookie session without the CSRF token', async () => {
    const response = await routeResponse(route.path, {
      method: 'POST',
      headers: cookieSession,
      body: JSON.stringify(route.body),
    });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'Invalid CSRF token' });
    expect(route.setter()).not.toHaveBeenCalled();
  });

  it('rejects a request with no dashboard credentials', async () => {
    const response = await routeResponse(route.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(route.body),
    });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'unauthorized' });
    expect(route.setter()).not.toHaveBeenCalled();
  });

  it('accepts a cookie session with a trusted origin and the CSRF token', async () => {
    const response = await routeResponse(route.path, {
      method: 'POST',
      headers: { ...cookieSession, [DASHBOARD_CSRF_HEADER]: 'test-csrf-token' },
      body: JSON.stringify(route.body),
    });

    expect(response.status).toBe(200);
    expect(route.setter()).toHaveBeenCalledWith(...route.expectedArgs);
  });
});
