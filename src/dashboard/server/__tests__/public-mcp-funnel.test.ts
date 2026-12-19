/**
 * PAN-4947 WI-5: the Funnel middleware rate-limits every public MCP request
 * while the switch is on, and leaves every other request alone. PAN-6731
 * WI-2: a routine request (status below 400, or an expected version probe)
 * is counted through `usage.record` and writes no Activity row; only a
 * non-routine request or a 429 is audited. The limiter clock, the audit sink
 * and the usage recorder are all injected (no real time, no event store).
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
import { invalidatePublicMcpConfig, PUBLIC_MCP_SURFACES, type PublicIngress } from '../../../lib/mcp/public-mcp.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { noteMcpRefusal, type McpRefusalNote } from '../mcp-refusal-note.js';
import { markRelaySocket } from '../public-ingress.js';
import { makePublicMcpFunnelLayer, type PublicMcpFunnelDeps } from '../public-mcp-funnel.js';
import { createFixedWindowLimiter } from '../public-mcp-rate-limit.js';
import { createPublicMcpUsageStore, type PublicMcpUsageStore } from '../public-mcp-usage.js';
import { remoteRequestGateLayer } from '../remote-request-gate.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';

const FUNNEL = { 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.7, 10.0.0.1' };
const FUNNEL_HEADER_ONLY = { 'tailscale-funnel-request': '?1' };
const originalHome = process.env.OVERDECK_HOME;
let home: string;
let clock: number;
let audit: ReturnType<typeof vi.fn<(entry: EmitActivityOptions) => void>>;
let usage: ReturnType<typeof vi.fn<(entry: { clientId: string | null; status: number; ingress: PublicIngress }) => void>>;
let app: Layer.Layer<never, never, never>;

function makeApp(route: Layer.Layer<never, never, never>, extra: Partial<PublicMcpFunnelDeps> = {}) {
  const middleware = makePublicMcpFunnelLayer({
    limiter: createFixedWindowLimiter({ now: () => clock }),
    audit,
    usage: { record: usage },
    ...extra,
  });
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
  usage = vi.fn<(entry: { clientId: string | null; status: number; ingress: PublicIngress }) => void>();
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
  it('never limits, audits or counts a non-Funnel request', async () => {
    for (let i = 0; i < 25; i += 1) expect((await send('POST', '/oauth/mcp/register', {})).status).toBe(200);
    expect(audit).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  });

  it('writes no entry and counts nothing for a Funnel surface request while the switch is off', async () => {
    await setPublicMcp(false);
    expect((await send('POST', '/mcp')).status).toBe(404);
    expect(audit).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  });

  it('writes no entry and counts nothing for a Funnel request outside the surfaces', async () => {
    expect((await send('GET', '/api/agents')).status).toBe(404);
    expect(audit).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  });

  it('refuses the 21st POST /oauth/mcp/register from one address with 429 and Retry-After', async () => {
    for (let i = 0; i < 20; i += 1) expect((await send('POST', '/oauth/mcp/register')).status).toBe(200);
    clock += 10_000;
    const refused = await send('POST', '/oauth/mcp/register');
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('50');
    expect(audit).toHaveBeenLastCalledWith({
      id: expect.stringMatching(/^mcp-refusal:429:/),
      source: 'dashboard', level: 'warn', audience: 'feed', message: 'Public MCP POST /oauth/mcp/register 429', details: '{"clientId":null,"ingress":"funnel"}',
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
    // 60 routine downloads are counted, not audited; only the 429 writes an entry.
    expect(usage.mock.calls[0]?.[0]).toEqual({ clientId: null, status: 200, ingress: 'funnel' });
    expect(audit).toHaveBeenCalledOnce();
    expect(audit.mock.calls[0]?.[0].message).toBe('Public MCP GET /mcp/bot-file 429');
    expect(JSON.stringify(usage.mock.calls)).not.toContain(token);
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

  it('counts every surface exactly once, writes no audit entry for any of them, and logs no secret', async () => {
    const token = await oauthToken('3');
    const surfaces = [...PUBLIC_MCP_SURFACES].map((surface) => surface.split(' ') as [string, string]);
    for (const [method, path] of surfaces) {
      const query = path === '/oauth/mcp/token' ? '?code=secret-code&code_verifier=secret-verifier' : '';
      await send(method, `${path}${query}`, { ...FUNNEL, authorization: `Bearer ${token}` });
    }
    expect(audit).not.toHaveBeenCalled();
    expect(usage).toHaveBeenCalledTimes(surfaces.length);
    // POST /mcp is the first surface; its credential resolves to the OAuth client id.
    expect(usage.mock.calls[0]?.[0]).toEqual({ clientId: `odc_${'3'.repeat(32)}`, status: 200, ingress: 'funnel' });
    const logged = JSON.stringify(usage.mock.calls);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain('odk_');
    expect(logged).not.toContain('code=');
    expect(logged).not.toContain('code_verifier');
    expect(logged).not.toContain('secret');
  });

  it('records the POST /mcp authorization scheme, never the token (PAN-5058)', async () => {
    // authScheme is an audit-only detail (usage.record carries no scheme), so this drives a
    // refused (401) response to keep the funnel's audit path reachable (PAN-6731 WI-2).
    const token = await oauthToken('4');
    expect(token).toMatch(/^odk_[0-9a-f]{64}$/);
    const layer = makeApp(HttpRouter.add('POST', '/mcp', Effect.succeed(HttpServerResponse.text('{}', { status: 401 }))));
    const cases: Array<[Record<string, string>, string]> = [
      [{ authorization: token }, 'bare'],
      [{ authorization: `Bearer ${token}` }, 'bearer'],
      [{}, 'none'],
      [{ authorization: 'Basic x' }, 'other'],
    ];
    for (const [auth, scheme] of cases) {
      audit.mockClear();
      await send('POST', '/mcp', { ...FUNNEL, ...auth }, layer);
      expect(audit).toHaveBeenCalledOnce();
      expect(JSON.parse(audit.mock.calls[0]![0].details ?? '{}')).toMatchObject({ authScheme: scheme });
      expect(audit.mock.calls[0]![0].details).not.toContain('odk_');
    }
  });

  it('counts the authorize page without using its client_id query as the usage key (PAN-6731)', async () => {
    await send('GET', `/oauth/mcp/authorize?client_id=odc_${'a'.repeat(32)}&state=s`);
    expect(audit).not.toHaveBeenCalled();
    expect(usage).toHaveBeenCalledOnce();
    expect(usage).toHaveBeenCalledWith({ clientId: null, status: 200, ingress: 'funnel' });
  });

  it.each(['x'.repeat(5000), 'odc_short', `odc_${'A'.repeat(32)}`, 'evil\nline'])(
    'counts a malformed authorize client_id as a null usage key (%#) (PAN-6731)',
    async (clientId) => {
      await send('GET', `/oauth/mcp/authorize?client_id=${encodeURIComponent(clientId)}&state=s`);
      expect(audit).not.toHaveBeenCalled();
      expect(usage).toHaveBeenCalledWith({ clientId: null, status: 200, ingress: 'funnel' });
    },
  );

  it('audits a failing route once with status 500, counts it refused, and lets the failure through', async () => {
    const failing = HttpRouter.add('POST', '/oauth/mcp/revoke', Effect.die(new Error('boom')));
    const layer = makeApp(failing);
    const outcome = await send('POST', '/oauth/mcp/revoke', FUNNEL, layer).then((r) => r.status, () => 'rejected');
    expect(outcome === 500 || outcome === 'rejected').toBe(true);
    expect(audit).toHaveBeenCalledOnce();
    expect(audit.mock.calls[0]?.[0].message).toBe('Public MCP POST /oauth/mcp/revoke 500');
    expect(usage).toHaveBeenCalledWith({ clientId: null, status: 500, ingress: 'funnel' });
  });

  // PAN-6291 FR-4: a POST /mcp the transport refused names the reason the route noted.
  function refusingMcpRoute(note: McpRefusalNote) {
    return HttpRouter.add('POST', '/mcp', Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      noteMcpRefusal(request, note);
      return HttpServerResponse.text('{}', { status: 400 });
    }));
  }

  it('writes no funnel entry for an expected version probe and counts it (PAN-6291, PAN-6731)', async () => {
    const token = await oauthToken('5');
    const layer = makeApp(refusingMcpRoute({ reason: 'unsupported-protocol-version', expectedProbe: true }));
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` }, layer)).status).toBe(400);
    expect(audit).not.toHaveBeenCalled();
    expect(usage).toHaveBeenCalledOnce();
    expect(usage).toHaveBeenCalledWith({ clientId: `odc_${'5'.repeat(32)}`, status: 400, ingress: 'funnel' });
    expect(JSON.stringify(usage.mock.calls)).not.toContain(token);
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

  it('counts a relay request with ingress relay, writing no audit entry (PAN-6731)', async () => {
    await setRelay(true);
    expect(await sendRelay('POST', '/oauth/mcp/register', '5.5.5.5', FUNNEL_HEADER_ONLY)).toBe(200);
    expect(audit).not.toHaveBeenCalled();
    expect(usage).toHaveBeenCalledOnce();
    expect(usage).toHaveBeenCalledWith({ clientId: null, status: 200, ingress: 'relay' });
  });

  it('writes no entry and counts nothing for a relay request while the relay switch is off', async () => {
    await setRelay(false);
    expect(await sendRelay('POST', '/oauth/mcp/register', '5.5.5.5', FUNNEL_HEADER_ONLY)).toBe(404);
    expect(audit).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  });
});

describe('public MCP usage counting (PAN-6731)', () => {
  // A client's first request schedules an immediate background write that
  // `snapshot()` does not wait for; let it land before `home` is removed.
  const stores: PublicMcpUsageStore[] = [];
  afterEach(async () => {
    await Promise.all(stores.splice(0).map((store) => store._settleForTests()));
  });

  function realUsageStore(onFirstConnection?: (info: { clientId: string; clientName: string | null; ingress: PublicIngress }) => void) {
    const store = createPublicMcpUsageStore({
      file: () => join(home, 'public-mcp-usage.json'),
      now: () => clock,
      readOAuth: async () => ({ clients: [], families: [] }),
      ...(onFirstConnection ? { onFirstConnection } : {}),
    });
    stores.push(store);
    return store;
  }

  it('a burst of 30 successful POST /mcp calls adds no Activity rows and counts 30 (PAN-6731)', async () => {
    const realUsage = realUsageStore();
    const layer = makeApp(reachedRoute, { usage: realUsage });
    const token = await oauthToken('1');
    for (let i = 0; i < 30; i += 1) {
      expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` }, layer)).status).toBe(200);
    }
    expect(audit).not.toHaveBeenCalled();
    const snapshot = await realUsage.snapshot();
    const row = snapshot.clients.find((c) => c.clientId === `odc_${'1'.repeat(32)}`);
    expect(row?.lastHour.ok).toBe(30);
  });

  it('a 429 still writes a warn row and counts as refused (PAN-6731)', async () => {
    const realUsage = realUsageStore();
    const layer = makeApp(reachedRoute, { usage: realUsage });
    const token = await oauthToken('2');
    for (let i = 0; i < 60; i += 1) {
      expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` }, layer)).status).toBe(200);
    }
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` }, layer)).status).toBe(429);
    expect(audit).toHaveBeenCalledOnce();
    expect(audit.mock.calls[0]?.[0]).toMatchObject({ level: 'warn', message: 'Public MCP POST /mcp 429' });
    const snapshot = await realUsage.snapshot();
    const row = snapshot.clients.find((c) => c.clientId === `odc_${'2'.repeat(32)}`);
    expect(row?.lastHour).toEqual({ ok: 60, refused: 1 });
  });

  it('a 200 request writes no row; a 429 and a refusal are feed; a 401 is diagnostic (PAN-6732)', async () => {
    const audienceFor = async (status: number) => {
      audit.mockClear();
      const layer = makeApp(HttpRouter.add('POST', '/mcp', Effect.succeed(HttpServerResponse.text('{}', { status }))));
      await send('POST', '/mcp', FUNNEL, layer);
      return audit.mock.calls.map(([entry]) => entry.audience);
    };
    expect(await audienceFor(200)).toEqual([]);
    // Every OAuth sign-in starts with a 401 challenge, so it is routine.
    expect(await audienceFor(401)).toEqual(['diagnostic']);
    expect(await audienceFor(403)).toEqual(['feed']);
    expect(await audienceFor(500)).toEqual(['feed']);

    audit.mockClear();
    for (let i = 0; i < 20; i += 1) expect((await send('POST', '/mcp')).status).toBe(200);
    expect(audit).not.toHaveBeenCalled();
    expect((await send('POST', '/mcp')).status).toBe(429);
    expect(audit.mock.calls.map(([entry]) => entry.audience)).toEqual(['feed']);
  });

  it('announces a new client once (PAN-6731)', async () => {
    const onFirstConnection = vi.fn();
    const realUsage = realUsageStore(onFirstConnection);
    const layer = makeApp(reachedRoute, { usage: realUsage });
    const token = await oauthToken('6');
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` }, layer)).status).toBe(200);
    expect((await send('POST', '/mcp', { ...FUNNEL, authorization: `Bearer ${token}` }, layer)).status).toBe(200);
    await realUsage._settleForTests();
    expect(onFirstConnection).toHaveBeenCalledOnce();
    expect(onFirstConnection).toHaveBeenCalledWith({ clientId: `odc_${'6'.repeat(32)}`, clientName: null, ingress: 'funnel' });
  });
});
