/**
 * PAN-4947 WI-5: the Funnel middleware rate-limits and audits every public MCP
 * request while the switch is on, and leaves every other request alone. The
 * limiter clock and the audit sink are injected (no real time, no event store).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmitActivityOptions } from '../../../lib/activity-logger.js';
import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidatePublicMcpConfig, PUBLIC_MCP_SURFACES } from '../../../lib/mcp/public-mcp.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { noteMcpRefusal, type McpRefusalNote } from '../mcp-refusal-note.js';
import { markRelaySocket } from '../public-ingress.js';
import { makePublicMcpFunnelLayer } from '../public-mcp-funnel.js';
import { createFixedWindowLimiter } from '../public-mcp-rate-limit.js';
import { remoteRequestGateLayer } from '../remote-request-gate.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';

const FUNNEL = { 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.7, 10.0.0.1' };
const FUNNEL_HEADER_ONLY = { 'tailscale-funnel-request': '?1' };
const originalHome = process.env.OVERDECK_HOME;
let home: string;
let clock: number;
let audit: ReturnType<typeof vi.fn<(entry: EmitActivityOptions) => void>>;
let app: Layer.Layer<never, never, never>;

function makeApp(route: Layer.Layer<never, never, never>) {
  const middleware = makePublicMcpFunnelLayer({ limiter: createFixedWindowLimiter({ now: () => clock }), audit });
  return Layer.mergeAll(remoteRequestGateLayer, middleware, route);
}

const reachedRoute = HttpRouter.add('*', '*', Effect.succeed(HttpServerResponse.text('reached')));

async function send(method: string, url: string, headers: Record<string, string> = FUNNEL, layer = app) {
  const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/', { method, headers }))
    .modify({ url, remoteAddress: Option.some('127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(layer),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; headers: Record<string, string> };
  return { status: raw.status, headers: raw.headers };
}

async function setPublicMcp(enabled: boolean): Promise<void> {
  await writeFile(join(home, 'config.yaml'), `mcp:\n  public:\n    enabled: ${enabled}\n`, 'utf8');
  invalidatePublicMcpConfig();
}

async function oauthToken(n: string): Promise<string> {
  const { token } = await createAccessToken({
    name: `bot ${n} (OAuth)`, scopes: ['read:state'], kind: 'token',
    oauthClientId: `odc_${n.repeat(32)}`, oauthFamilyId: n.repeat(32),
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  });
  return token;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4947-funnel-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'funnel-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
  invalidatePublicMcpConfig();
  clock = 1_000_000;
  audit = vi.fn<(entry: EmitActivityOptions) => void>();
  app = makeApp(reachedRoute);
  await setPublicMcp(true);
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
  invalidatePublicMcpConfig();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('public MCP Funnel middleware (PAN-4947)', () => {
  it('never limits or audits a non-Funnel request', async () => {
    for (let i = 0; i < 25; i += 1) expect((await send('POST', '/oauth/mcp/register', {})).status).toBe(200);
    expect(audit).not.toHaveBeenCalled();
  });

  it('writes no entry for a Funnel surface request while the switch is off', async () => {
    await setPublicMcp(false);
    expect((await send('POST', '/mcp')).status).toBe(404);
    expect(audit).not.toHaveBeenCalled();
  });

  it('writes no entry for a Funnel request outside the surfaces', async () => {
    expect((await send('GET', '/api/agents')).status).toBe(404);
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses the 21st POST /oauth/mcp/register from one address with 429 and Retry-After', async () => {
    for (let i = 0; i < 20; i += 1) expect((await send('POST', '/oauth/mcp/register')).status).toBe(200);
    clock += 10_000;
    const refused = await send('POST', '/oauth/mcp/register');
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('50');
    expect(audit).toHaveBeenLastCalledWith({
      source: 'dashboard', level: 'warn', message: 'Public MCP POST /oauth/mcp/register 429', details: '{"clientId":null,"ingress":"funnel"}',
    });
    expect((await send('POST', '/oauth/mcp/register', { ...FUNNEL, 'x-forwarded-for': '198.51.100.9' })).status).toBe(200);
    clock += 50_000;
    expect((await send('POST', '/oauth/mcp/register')).status).toBe(200);
  });

  it('gives the authorize status poll its own 60-per-minute bucket', async () => {
    for (let i = 0; i < 60; i += 1) expect((await send('GET', '/oauth/mcp/authorize/status?id=x')).status).toBe(200);
    expect((await send('GET', '/oauth/mcp/authorize/status?id=x')).status).toBe(429);
    // The other sign-in endpoints still have their own 20-per-minute address bucket.
    expect((await send('POST', '/oauth/mcp/token')).status).toBe(200);
  });

  it('gives bot task file downloads their own 60-per-minute bucket and never audits the token (PAN-6363)', async () => {
    const token = 'T'.repeat(43);
    for (let i = 0; i < 60; i += 1) expect((await send('GET', `/mcp/bot-file?t=${token}`)).status).toBe(200);
    expect((await send('GET', `/mcp/bot-file?t=${token}`)).status).toBe(429);
    // The address bucket for the other surfaces is untouched.
    expect((await send('POST', '/oauth/mcp/token')).status).toBe(200);
    expect(audit.mock.calls[0]?.[0]).toEqual({
      source: 'dashboard', level: 'info', message: 'Public MCP GET /mcp/bot-file 200',
      details: JSON.stringify({ clientId: null, ingress: 'funnel' }),
    });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(token);
  });

  it('limits POST /mcp per OAuth token, 60 per minute', async () => {
    const first = await oauthToken('1');
    const second = await oauthToken('2');
    for (let i = 0; i < 60; i += 1) {
      expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${first}` })).status).toBe(200);
    }
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${first}` })).status).toBe(429);
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${second}` })).status).toBe(200);
  });

  it('puts a POST /mcp without an OAuth token in the 20-per-minute address bucket', async () => {
    const { token } = await createAccessToken({ name: 'cli', scopes: ['read:state'], kind: 'token' });
    for (let i = 0; i < 20; i += 1) {
      expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` })).status).toBe(200);
    }
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` })).status).toBe(429);
  });

  it('audits every surface exactly once, with the OAuth client id and never a secret', async () => {
    const token = await oauthToken('3');
    const surfaces = [...PUBLIC_MCP_SURFACES].map((surface) => surface.split(' ') as [string, string]);
    for (const [method, path] of surfaces) {
      const query = path === '/oauth/mcp/token' ? '?code=secret-code&code_verifier=secret-verifier' : '';
      await send(method, `${path}${query}`, { ...FUNNEL, authorization: `Bearer ${token}` });
    }
    expect(audit).toHaveBeenCalledTimes(surfaces.length);
    expect(audit.mock.calls.map(([entry]) => entry.message)).toEqual(
      surfaces.map(([method, path]) => `Public MCP ${method} ${path} 200`),
    );
    expect(audit.mock.calls[0]?.[0].details).toBe(JSON.stringify({ clientId: `odc_${'3'.repeat(32)}`, authScheme: 'bearer', ingress: 'funnel' }));
    const logged = JSON.stringify(audit.mock.calls);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain('odk_');
    expect(logged).not.toContain('code=');
    expect(logged).not.toContain('code_verifier');
    expect(logged).not.toContain('secret');
    for (const [entry] of audit.mock.calls) expect(`${entry.message} ${entry.details}`).not.toContain('?');
  });

  it('records the POST /mcp authorization scheme, never the token (PAN-5058)', async () => {
    const token = await oauthToken('4');
    expect(token).toMatch(/^odk_[0-9a-f]{64}$/);
    const cases: Array<[Record<string, string>, string]> = [
      [{ authorization: token }, 'bare'],
      [{ authorization: `Bearer ${token}` }, 'bearer'],
      [{}, 'none'],
      [{ authorization: 'Basic x' }, 'other'],
    ];
    for (const [auth, scheme] of cases) {
      audit.mockClear();
      await send('POST', '/mcp', { ...FUNNEL, ...auth });
      expect(audit).toHaveBeenCalledOnce();
      expect(JSON.parse(audit.mock.calls[0]![0].details ?? '{}')).toMatchObject({ authScheme: scheme });
      expect(audit.mock.calls[0]![0].details).not.toContain('odk_');
    }
  });

  it('audits the authorize page with its client_id and a message without the query', async () => {
    await send('GET', `/oauth/mcp/authorize?client_id=odc_${'a'.repeat(32)}&state=s`);
    expect(audit).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledWith({
      source: 'dashboard', level: 'info', message: 'Public MCP GET /oauth/mcp/authorize 200',
      details: JSON.stringify({ clientId: `odc_${'a'.repeat(32)}`, ingress: 'funnel' }),
    });
  });

  it.each(['x'.repeat(5000), 'odc_short', `odc_${'A'.repeat(32)}`, 'evil\nline'])(
    'audits a malformed authorize client_id as null (%#)',
    async (clientId) => {
      await send('GET', `/oauth/mcp/authorize?client_id=${encodeURIComponent(clientId)}&state=s`);
      expect(audit).toHaveBeenCalledOnce();
      expect(audit.mock.calls[0]?.[0].details).toBe('{"clientId":null,"ingress":"funnel"}');
    },
  );

  it('audits a failing route once with status 500 and lets the failure through', async () => {
    const failing = HttpRouter.add('POST', '/oauth/mcp/revoke', Effect.die(new Error('boom')));
    const layer = makeApp(failing);
    const outcome = await send('POST', '/oauth/mcp/revoke', FUNNEL, layer).then((r) => r.status, () => 'rejected');
    expect(outcome === 500 || outcome === 'rejected').toBe(true);
    expect(audit).toHaveBeenCalledOnce();
    expect(audit.mock.calls[0]?.[0].message).toBe('Public MCP POST /oauth/mcp/revoke 500');
  });

  // PAN-6291 FR-4: a POST /mcp the transport refused names the reason the route noted.
  function refusingMcpRoute(note: McpRefusalNote) {
    return HttpRouter.add('POST', '/mcp', Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      noteMcpRefusal(request, note);
      return HttpServerResponse.text('{}', { status: 400 });
    }));
  }

  it('names an expected version probe on the POST /mcp entry (PAN-6291)', async () => {
    const token = await oauthToken('5');
    const layer = makeApp(refusingMcpRoute({ reason: 'unsupported-protocol-version', expectedProbe: true }));
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` }, layer)).status).toBe(400);
    expect(audit).toHaveBeenCalledOnce();
    const entry = audit.mock.calls[0]![0];
    expect(entry.level).toBe('info');
    expect(entry.message).toBe('Public MCP POST /mcp 400 (version probe)');
    expect(entry.details).toContain('"reason":"unsupported-protocol-version"');
    expect(entry.details).toContain('"expected":"version-probe"');
    expect(entry.details).not.toContain(token);
  });

  it('names a refusal reason on the POST /mcp entry (PAN-6291)', async () => {
    const layer = makeApp(refusingMcpRoute({ reason: 'invalid-json', expectedProbe: false }));
    expect((await send('POST', '/mcp', FUNNEL, layer)).status).toBe(400);
    expect(audit).toHaveBeenCalledOnce();
    const entry = audit.mock.calls[0]![0];
    expect(entry.level).toBe('info');
    expect(entry.message).toBe('Public MCP POST /mcp 400 (refused: invalid-json)');
    expect(JSON.parse(entry.details ?? '{}')).toMatchObject({ reason: 'invalid-json' });
    expect(JSON.parse(entry.details ?? '{}')).not.toHaveProperty('expected');
  });
});

describe('public MCP middleware over the relay (PAN-5492)', () => {
  const HOST = 'abcdefghijk2.mcp.overdeck.ai';

  async function setRelay(relayEnabled: boolean): Promise<void> {
    await writeFile(
      join(home, 'config.yaml'),
      `mcp:\n  public:\n    enabled: true\n    relay:\n      enabled: ${relayEnabled}\n      hostname: ${HOST}\n`,
      'utf8',
    );
    invalidatePublicMcpConfig();
  }

  /** A request on a relay-tagged socket whose x-forwarded-for and Funnel header the visitor chose. */
  async function sendRelay(method: string, url: string, clientIp: string, headers: Record<string, string> = {}) {
    const socket = new PassThrough();
    markRelaySocket(socket, { clientIp });
    const base = HttpServerRequest.fromWeb(new Request('http://dashboard.test/', { method, headers }));
    Object.defineProperty(base.source, 'socket', { value: socket });
    const request = base.modify({ url, remoteAddress: Option.some('127.0.0.1') });
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(app),
      (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
    )));
    return (response as unknown as { status: number }).status;
  }

  it('limits a relay request on the tag IP, never x-forwarded-for', async () => {
    await setRelay(true);
    const spoofed = { 'x-forwarded-for': '9.9.9.9', ...FUNNEL_HEADER_ONLY };
    for (let i = 0; i < 20; i += 1) expect(await sendRelay('POST', '/oauth/mcp/register', '5.5.5.5', spoofed)).toBe(200);
    expect(await sendRelay('POST', '/oauth/mcp/register', '5.5.5.5', { 'x-forwarded-for': '9.9.9.8' })).toBe(429);
    expect(await sendRelay('POST', '/oauth/mcp/register', '5.5.5.6', spoofed)).toBe(200);
  });

  it('audits a relay request with ingress relay', async () => {
    await setRelay(true);
    expect(await sendRelay('POST', '/oauth/mcp/register', '5.5.5.5', FUNNEL_HEADER_ONLY)).toBe(200);
    expect(audit).toHaveBeenCalledOnce();
    expect(audit.mock.calls[0]![0].details).toBe('{"clientId":null,"ingress":"relay"}');
  });

  it('writes no entry for a relay request while the relay switch is off', async () => {
    await setRelay(false);
    expect(await sendRelay('POST', '/oauth/mcp/register', '5.5.5.5', FUNNEL_HEADER_ONLY)).toBe(404);
    expect(audit).not.toHaveBeenCalled();
  });
});
