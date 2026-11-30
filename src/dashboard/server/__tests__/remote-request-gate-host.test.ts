/**
 * PAN-5687 F-2: DNS rebinding. A page on an attacker's domain that re-resolves
 * to 127.0.0.1 reaches the dashboard from a loopback peer, with no credential
 * and its own domain in `Host`. Before this check the gate passed it as a
 * trusted local caller, so the page could read every GET route (settings,
 * conversations, transcripts). The gate now requires the `Host` header to name
 * this machine for uncredentialed local trust; credentialed requests and the
 * local callers below keep working.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { hostnameOfHostHeader, isAllowedLocalHost, remoteRequestGateLayer } from '../remote-request-gate.js';

const INTERNAL = 'host-allowlist-internal-token';
const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'API_PORT', 'PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_TRAEFIK_ENABLED', 'OVERDECK_TRAEFIK_DOMAIN', 'TRAEFIK_DOMAIN', 'OVERDECK_ALLOWED_HOSTS'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let home: string;

const reachedRoute = HttpRouter.add('*', '*', Effect.succeed(HttpServerResponse.text('reached')));
const app = Layer.mergeAll(remoteRequestGateLayer, reachedRoute);

async function send(method: string, path: string, headers: Record<string, string>, peer = '127.0.0.1') {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost:3011${path}`, { method, headers }))
    .modify({ remoteAddress: Option.some(peer) });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as { status: number; body: { body?: Uint8Array } };
  return { status: raw.status, text: raw.body?.body ? new TextDecoder().decode(raw.body.body) : '' };
}

function resetCaches(): void {
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();
}

beforeEach(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = await mkdtemp(join(tmpdir(), 'pan-5687-host-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL;
  process.env.API_PORT = '3011';
  delete process.env.PORT;
  delete process.env.DASHBOARD_URL;
  process.env.OVERDECK_TRUSTED_ORIGINS = 'https://dash.example.com';
  process.env.OVERDECK_TRAEFIK_ENABLED = '1';
  process.env.OVERDECK_TRAEFIK_DOMAIN = 'overdeck.localhost';
  delete process.env.TRAEFIK_DOMAIN;
  delete process.env.OVERDECK_ALLOWED_HOSTS;
  resetCaches();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetCaches();
  await rm(home, { recursive: true, force: true });
});

describe('a DNS-rebinding page is refused (PAN-5687 F-2)', () => {
  it('refuses an uncredentialed loopback GET whose Host is a foreign domain', async () => {
    const res = await send('GET', '/api/settings', { host: 'rebind.evil.example:3011', 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.text)).toMatchObject({ code: 'host-not-allowed' });
  });

  it('refuses the same shape on conversations, the event stream and a POST', async () => {
    for (const [method, path] of [['GET', '/api/conversations'], ['GET', '/events/stream'], ['POST', '/api/issues/PAN-1/deep-wipe']] as const) {
      expect((await send(method, path, { host: 'rebind.evil.example:3011' })).status, path).toBe(403);
    }
  });

  it('does not let a look-alike suffix pass (localhost.evil.example, evil-ts.net)', async () => {
    expect((await send('GET', '/api/settings', { host: 'localhost.evil.example:3011' })).status).toBe(403);
    expect((await send('GET', '/api/settings', { host: 'evil-ts.net' })).status).toBe(403);
  });
});

describe('local and credentialed callers keep working', () => {
  it('the dashboard UI and CLI on localhost, 127.0.0.1 and [::1]', async () => {
    for (const host of ['localhost:3011', '127.0.0.1:3011', '[::1]:3011', 'LOCALHOST:3011']) {
      expect((await send('GET', '/api/settings', { host })).text, host).toBe('reached');
    }
  });

  it('a request with no Host header (HTTP/1.0 tooling)', async () => {
    expect((await send('GET', '/api/settings', {})).text).toBe('reached');
  });

  it('https://overdeck.localhost via Traefik, and workspace *.localhost hosts', async () => {
    expect((await send('GET', '/api/settings', { host: 'overdeck.localhost' })).text).toBe('reached');
    expect((await send('GET', '/api/settings', { host: 'api-feature-pan-1.myn.localhost' })).text).toBe('reached');
  });

  it('workspace containers calling host.docker.internal or the bridge IP', async () => {
    expect((await send('GET', '/api/settings', { host: 'host.docker.internal:3011' })).text).toBe('reached');
    expect((await send('GET', '/api/settings', { host: '172.17.0.1:3011' })).text).toBe('reached');
  });

  it('Tailscale Serve and a configured dashboard domain (a trusted origin)', async () => {
    expect((await send('GET', '/api/settings', { host: 'box.tail1234.ts.net' })).text).toBe('reached');
    expect((await send('GET', '/api/settings', { host: 'dash.example.com' })).text).toBe('reached');
  });

  it("this machine's own hostname", async () => {
    expect((await send('GET', '/api/settings', { host: `${hostname()}:3011` })).text).toBe('reached');
  });

  it('OVERDECK_ALLOWED_HOSTS, exact and suffix entries', async () => {
    process.env.OVERDECK_ALLOWED_HOSTS = 'lab.internal, .corp.example';
    expect((await send('GET', '/api/settings', { host: 'lab.internal:3011' })).text).toBe('reached');
    expect((await send('GET', '/api/settings', { host: 'box.corp.example' })).text).toBe('reached');
  });

  it('a credentialed request is judged by its credential, whatever its Host', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    expect((await send('GET', '/api/issues', { host: 'anything.example', authorization: `Bearer ${token}` })).text).toBe('reached');
    expect((await send('GET', '/api/settings', { host: 'anything.example', 'x-overdeck-internal-token': INTERNAL })).text).toBe('reached');
    expect((await send('GET', '/api/settings', { host: 'anything.example', cookie: dashboardSessionCookieHeader().split(';')[0]! })).text).toBe('reached');
  });
});

describe('hostnameOfHostHeader', () => {
  it('strips the port, brackets and a trailing dot', () => {
    expect(hostnameOfHostHeader('Example.COM:3011')).toBe('example.com');
    expect(hostnameOfHostHeader('[::1]:3011')).toBe('::1');
    expect(hostnameOfHostHeader('::1')).toBe('::1');
    expect(hostnameOfHostHeader('example.com.')).toBe('example.com');
    expect(hostnameOfHostHeader('localhost.:3011')).toBe('localhost');
    expect(isAllowedLocalHost('  ')).toBe(true);
  });
});
