/**
 * PAN-5714: the supervisor (127.0.0.1:3012) accepted a cross-site
 * `POST /restart-dashboard` from any web page and served `/status` to a
 * DNS-rebinding page. `supervisorGate` now refuses both, and a restart needs
 * the internal token or the dashboard CSRF token a dashboard tab holds.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetInternalTokenCacheForTests, dashboardCsrfTokenFor } from '../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests, dashboardCsrfToken } from '../../dashboard/server/routes/dashboard-auth.js';
import { SUPERVISOR_ROUTES, supervisorGate, type SupervisorGateDeps } from '../request-gate.js';

const INTERNAL = 'supervisor-gate-internal-token';
const TRUSTED = ['http://localhost:3011', 'http://127.0.0.1:3011', 'https://overdeck.localhost'];
const deps: SupervisorGateDeps = { trustedOrigins: TRUSTED, internalToken: INTERNAL, csrfToken: dashboardCsrfTokenFor(INTERNAL, {}), env: {} };
const LOCAL = { host: '127.0.0.1:3012' };

function gate(method: string, url: string, headers: Record<string, string> = {}) {
  return supervisorGate({ method, url, headers: { ...LOCAL, ...headers } }, deps);
}

describe('supervisorGate refuses browser attacks (PAN-5714)', () => {
  it('refuses a cross-site no-cors POST /restart-dashboard with 403 cross-site', () => {
    expect(gate('POST', '/restart-dashboard', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }))
      .toEqual({ kind: 'reject', status: 403, body: { error: 'cross-site request refused', code: 'cross-site' } });
    expect(gate('POST', '/restart-dashboard', { origin: 'null' })).toMatchObject({ status: 403, body: { code: 'cross-site' } });
    expect(gate('POST', '/restart-dashboard', { 'sec-fetch-site': 'cross-site' })).toMatchObject({ status: 403, body: { code: 'cross-site' } });
  });

  it('refuses a DNS-rebinding read of /status and /tts-status with 403 host-not-allowed', () => {
    for (const url of ['/status', '/tts-status', '/health']) {
      expect(gate('GET', url, { host: 'rebind.evil.example:3012' }), url)
        .toEqual({ kind: 'reject', status: 403, body: { error: 'Host not allowed', code: 'host-not-allowed' } });
    }
  });

  it('refuses a restart with no credential with 401, from a local process or a trusted tab without its CSRF token', () => {
    expect(gate('POST', '/restart-dashboard')).toEqual({ kind: 'reject', status: 401, body: { error: 'unauthorized' } });
    expect(gate('POST', '/restart-dashboard', { origin: 'http://localhost:3011' })).toMatchObject({ status: 401 });
    expect(gate('POST', '/restart-dashboard', { origin: 'http://localhost:3011', 'x-overdeck-csrf-token': 'wrong' })).toMatchObject({ status: 401 });
    // A CSRF token is a browser credential: without its trusted Origin it does not count.
    expect(gate('POST', '/restart-dashboard', { 'x-overdeck-csrf-token': deps.csrfToken! })).toMatchObject({ status: 401 });
    expect(gate('POST', '/restart-dashboard', { 'x-overdeck-internal-token': 'wrong' })).toMatchObject({ status: 401 });
  });

  it('refuses a preflight from another site and answers 404 for undeclared paths', () => {
    expect(gate('OPTIONS', '/restart-dashboard', { origin: 'https://evil.example' })).toMatchObject({ status: 403 });
    expect(gate('GET', '/restart-dashboard')).toEqual({ kind: 'reject', status: 404, body: { error: 'not found' } });
    expect(gate('POST', '/status')).toMatchObject({ status: 404 });
  });

  it('refuses every restart when no internal token is configured', () => {
    const none = { ...deps, internalToken: null, csrfToken: null };
    expect(supervisorGate({ method: 'POST', url: '/restart-dashboard', headers: { ...LOCAL, 'x-overdeck-internal-token': '' } }, none)).toMatchObject({ status: 401 });
  });
});

describe('supervisorGate keeps legitimate callers working', () => {
  it('admits a restart carrying the internal token, as a header or a Bearer', () => {
    expect(gate('POST', '/restart-dashboard', { 'x-overdeck-internal-token': INTERNAL })).toMatchObject({ kind: 'route', route: { id: 'restart-dashboard' } });
    expect(gate('POST', '/restart-dashboard', { authorization: `Bearer ${INTERNAL}` })).toMatchObject({ kind: 'route', route: { id: 'restart-dashboard' } });
  });

  it('admits the dashboard Force Restart fallback: a trusted tab with its CSRF token, after its preflight', () => {
    for (const origin of TRUSTED) {
      expect(gate('OPTIONS', '/restart-dashboard', { origin, host: '127.0.0.1:3012' }), origin).toEqual({ kind: 'preflight' });
      expect(gate('POST', '/restart-dashboard', { origin, 'x-overdeck-csrf-token': deps.csrfToken!, 'content-type': 'application/json' }), origin)
        .toMatchObject({ kind: 'route', route: { id: 'restart-dashboard' } });
    }
  });

  it('admits the restart announcer and pan diagnose probes (no Origin, local Host)', () => {
    expect(gate('GET', '/health')).toMatchObject({ kind: 'route', route: { id: 'health' } });
    expect(gate('GET', '/status')).toMatchObject({ kind: 'route', route: { id: 'status' } });
    expect(gate('GET', '/tts-status', { host: 'localhost:3012' })).toMatchObject({ kind: 'route', route: { id: 'tts-status' } });
    expect(gate('GET', '/status?verbose=1')).toMatchObject({ kind: 'route', route: { id: 'status' } });
  });
});

describe('supervisor route table', () => {
  it('declares an auth policy and a reason for every route, and serves nothing else', () => {
    expect(new Set(SUPERVISOR_ROUTES.map((route) => `${route.method} ${route.path}`)).size).toBe(SUPERVISOR_ROUTES.length);
    for (const route of SUPERVISOR_ROUTES) {
      expect(['local', 'restart'], route.path).toContain(route.auth);
      expect(route.reason.trim().length, route.path).toBeGreaterThan(10);
      const noCredential = gate(route.method, route.path);
      if (route.auth === 'restart') expect(noCredential, route.path).toMatchObject({ status: 401 });
      else expect(noCredential, route.path).toMatchObject({ kind: 'route', route: { id: route.id } });
    }
  });
});

describe('the CSRF token the supervisor checks', () => {
  const saved = { home: process.env.OVERDECK_HOME, internal: process.env.OVERDECK_INTERNAL_TOKEN, csrf: process.env.OVERDECK_DASHBOARD_CSRF_TOKEN };
  let home = '';
  beforeEach(() => {
    // An empty home, so the token comes from the env and not from a real internal-token file.
    home = mkdtempSync(join(tmpdir(), 'pan-5714-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL;
    delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });
  afterEach(() => {
    if (saved.home === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = saved.home;
    rmSync(home, { recursive: true, force: true });
    if (saved.internal === undefined) delete process.env.OVERDECK_INTERNAL_TOKEN;
    else process.env.OVERDECK_INTERNAL_TOKEN = saved.internal;
    if (saved.csrf === undefined) delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
    else process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = saved.csrf;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });

  it('is the token the dashboard hands its tabs', () => {
    expect(dashboardCsrfToken()).toBe(dashboardCsrfTokenFor(INTERNAL, {}));
  });
});
