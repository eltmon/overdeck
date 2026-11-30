/**
 * PAN-5687 F-1: the remote request gate refuses a browser request from another
 * site (rule 1b). Before this rule the gate passed every uncredentialed
 * loopback request, so any web page in the operator's browser could POST
 * `text/plain` JSON to a route whose handler has no CSRF check (deep-wipe,
 * merge, answer-question, update/install). The legitimate callers below must
 * keep passing: the pan CLI, harness hooks, the MCP proxy, the dashboard UI on
 * localhost and on overdeck.localhost, the desktop app, Anywhere channels, the
 * smee webhook relay and the Shared Sessions share-probe.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import type { ChannelMarker } from '../channel-peer.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { isCrossSiteBrowserRequest, remoteGateRejection, remoteRequestGateLayer } from '../remote-request-gate.js';

const INTERNAL = 'cross-site-internal-token';
const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'API_PORT', 'PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_TRAEFIK_ENABLED', 'OVERDECK_TRAEFIK_DOMAIN', 'TRAEFIK_DOMAIN'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let home: string;

const reachedRoute = HttpRouter.add('*', '*', Effect.succeed(HttpServerResponse.text('reached')));
const app = Layer.mergeAll(remoteRequestGateLayer, reachedRoute);

type Opts = { peer?: string; headers?: Record<string, string>; body?: string };

function makeRequest(method: string, path: string, opts: Opts = {}) {
  return HttpServerRequest.fromWeb(new Request(`http://localhost:3011${path}`, { method, headers: opts.headers, body: opts.body }))
    .modify({ remoteAddress: Option.some(opts.peer ?? '127.0.0.1') });
}

async function send(method: string, path: string, opts: Opts = {}) {
  const request = makeRequest(method, path, opts);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as { status: number; body: { body?: Uint8Array } };
  return { status: raw.status, text: raw.body?.body ? new TextDecoder().decode(raw.body.body) : '' };
}

function sessionCookie(): string {
  return dashboardSessionCookieHeader().split(';')[0]!;
}

beforeEach(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = await mkdtemp(join(tmpdir(), 'pan-5687-cross-site-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL;
  process.env.API_PORT = '3011';
  delete process.env.PORT;
  delete process.env.DASHBOARD_URL;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  process.env.OVERDECK_TRAEFIK_ENABLED = '1';
  process.env.OVERDECK_TRAEFIK_DOMAIN = 'overdeck.localhost';
  delete process.env.TRAEFIK_DOMAIN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();
  await rm(home, { recursive: true, force: true });
});

describe('a web page on another site is refused (PAN-5687 F-1)', () => {
  it('refuses a cross-site text/plain form POST to an unguarded destructive route', async () => {
    const res = await send('POST', '/api/issues/PAN-1/deep-wipe', {
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' },
      body: '{"deleteWorkspace":true}',
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.text)).toMatchObject({ code: 'cross-site' });
  });

  it('refuses the same POST to answer an agent question and to install an update', async () => {
    for (const path of ['/api/agents/agent-pan-1/answer-question', '/api/update/install', '/api/issues/PAN-1/merge']) {
      const res = await send('POST', path, { headers: { origin: 'https://evil.example', 'content-type': 'text/plain' }, body: '{}' });
      expect(res.status, path).toBe(403);
    }
  });

  it('refuses Origin: null (a sandboxed frame or a data: URL)', async () => {
    expect((await send('POST', '/api/shutdown', { headers: { origin: 'null' } })).status).toBe(403);
  });

  it('refuses a page on another localhost port even though the SameSite=Strict session cookie rides along', async () => {
    const res = await send('POST', '/api/projects/overdeck/auto-merge-default', {
      headers: { origin: 'http://localhost:5173', 'sec-fetch-site': 'same-site', cookie: sessionCookie(), 'content-type': 'text/plain' },
      body: '{"enabled":true}',
    });
    expect(res.status).toBe(403);
  });

  it('refuses a cross-site GET with no Origin (an <img> pointed at a mutating GET)', async () => {
    expect((await send('GET', '/api/settings', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
  });

  it('does not let a cached Basic credential exempt a cross-site request', async () => {
    const res = await send('POST', '/api/shutdown', { headers: { origin: 'https://evil.example', authorization: 'Basic dTpw' } });
    expect(res.status).toBe(403);
  });
});

describe('legitimate callers keep working', () => {
  it('(1) the pan CLI: loopback, no Origin, internal token header', async () => {
    const res = await send('POST', '/api/issues/PAN-1/abort', { headers: { 'x-overdeck-internal-token': INTERNAL, 'content-type': 'application/json' }, body: '{}' });
    expect(res.text).toBe('reached');
  });

  it('(1) a plain curl from an agent shell: loopback, no Origin, no credential, form encoding', async () => {
    const res = await send('POST', '/api/cloister/start', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x' });
    expect(res.text).toBe('reached');
  });

  it('(2) harness hooks: JSON POST with and without the internal token', async () => {
    const withToken = await send('POST', '/api/hooks/turn-complete', { headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': INTERNAL }, body: '{}' });
    const permissionHook = await send('POST', '/api/hooks/permission-event', { headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(withToken.text).toBe('reached');
    expect(permissionHook.text).toBe('reached');
  });

  it('(3) the overdeck MCP server proxying a tool call with its per-agent bearer token', async () => {
    const { token } = await createAccessToken({ name: 'agent-pan-1 mcp', scopes: ['tell'], kind: 'token' });
    const res = await send('POST', '/api/agents/agent-pan-1/tell', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
      body: '{"message":"hi"}',
    });
    expect(res.text).toBe('reached');
  });

  it('(4) the dashboard UI at http://localhost:3011 (same origin, cookie)', async () => {
    const res = await send('POST', '/api/issues/PAN-1/abort', {
      headers: { origin: 'http://localhost:3011', 'sec-fetch-site': 'same-origin', cookie: sessionCookie(), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.text).toBe('reached');
    expect((await send('GET', '/api/settings', { headers: { 'sec-fetch-site': 'same-origin' } })).text).toBe('reached');
  });

  it('(4) the dashboard UI at https://overdeck.localhost behind Traefik', async () => {
    const res = await send('POST', '/api/issues/PAN-1/abort', {
      headers: {
        origin: 'https://overdeck.localhost', host: 'overdeck.localhost', 'sec-fetch-site': 'same-origin',
        cookie: sessionCookie(), 'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(res.text).toBe('reached');
  });

  it('(5) the desktop app window on the embedded server origin http://127.0.0.1:<port>', async () => {
    const res = await send('POST', '/api/issues/PAN-1/abort', {
      headers: { origin: 'http://127.0.0.1:3011', 'sec-fetch-site': 'same-origin', cookie: sessionCookie(), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.text).toBe('reached');
  });

  it('(6) an Anywhere link channel is judged by its channel credential, never by Origin', () => {
    const link: ChannelMarker = { mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null };
    const request = makeRequest('POST', '/api/issues/PAN-1/abort', { headers: { origin: 'https://evil.example' } });
    expect(remoteGateRejection(request, link)).toEqual({ status: 401 });
  });

  it('(6) the smee relay forwarding a GitHub webhook, and the Shared Sessions share-probe', async () => {
    const webhook = await send('POST', '/api/webhooks/github', { headers: { 'content-type': 'application/json', 'x-github-event': 'ping' }, body: '{}' });
    const probe = await send('GET', '/api/share-probe', { headers: { origin: 'https://share.overdeck.ai', 'sec-fetch-site': 'cross-site' } });
    expect(webhook.text).toBe('reached');
    expect(probe.text).toBe('reached');
  });

  it('isCrossSiteBrowserRequest treats a trusted Origin with surrounding space as trusted', () => {
    expect(isCrossSiteBrowserRequest({ origin: ' http://localhost:3011 ' })).toBe(false);
  });
});
