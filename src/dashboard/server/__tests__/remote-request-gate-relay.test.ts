/**
 * PAN-5492 W-4: the gate admits an overdeck.ai relay request only to the nine Public MCP
 * surfaces, and only while mcp.public.enabled, mcp.public.relay.enabled and a valid relay
 * hostname all hold. A relay visitor controls every header, so the Funnel header and
 * x-forwarded-for change nothing.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidatePublicMcpConfig, PUBLIC_MCP_SURFACES } from '../../../lib/mcp/public-mcp.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { markRelaySocket } from '../public-ingress.js';
import { remoteRequestGateLayer } from '../remote-request-gate.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const FUNNEL = { 'tailscale-funnel-request': '?1' };
const originalHome = process.env.OVERDECK_HOME;
let home: string;

const reachedRoute = HttpRouter.add('*', '*', Effect.succeed(HttpServerResponse.text('reached')));
const app = Layer.mergeAll(remoteRequestGateLayer, reachedRoute);

/** A request on a relay-tagged socket; its reported peer is 127.0.0.1. */
function relayRequest(method: string, rawUrl: string, headers: Record<string, string>, clientIp: string, via?: 'gateway') {
  const socket = new PassThrough();
  markRelaySocket(socket, { clientIp, via });
  const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/', { method, headers }));
  Object.defineProperty(request.source, 'socket', { value: socket });
  return request.modify({ url: rawUrl, remoteAddress: Option.some('127.0.0.1') });
}

async function status(request: HttpServerRequest.HttpServerRequest): Promise<number> {
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  return (response as { status: number }).status;
}

const relay = (method: string, rawUrl: string, headers: Record<string, string> = {}) =>
  status(relayRequest(method, rawUrl, headers, '198.51.100.7'));

const funnel = (method: string, rawUrl: string) => status(
  HttpServerRequest.fromWeb(new Request('http://dashboard.test/', { method, headers: FUNNEL }))
    .modify({ url: rawUrl, remoteAddress: Option.some('127.0.0.1') }),
);

async function setConfig(opts: { publicEnabled: boolean; relayEnabled: boolean; hostname: string | null; shared?: boolean }): Promise<void> {
  const hostname = opts.hostname === null ? '' : `\n      hostname: ${opts.hostname}`;
  const shared = opts.shared === undefined ? '' : `\n      shared: ${opts.shared}`;
  await writeFile(
    join(home, 'config.yaml'),
    `mcp:\n  public:\n    enabled: ${opts.publicEnabled}\n    relay:\n      enabled: ${opts.relayEnabled}${hostname}${shared}\n`,
    'utf8',
  );
  invalidatePublicMcpConfig();
}

const SURFACES = [...PUBLIC_MCP_SURFACES].map((surface) => surface.split(' ') as [string, string]);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-5492-gate-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'gate-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
  invalidatePublicMcpConfig();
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

describe('remote request gate: Public MCP through the relay (PAN-5492)', () => {
  it('admits every Public MCP surface while all three switches hold', async () => {
    await setConfig({ publicEnabled: true, relayEnabled: true, hostname: HOST });
    expect(SURFACES).toHaveLength(9);
    for (const [method, path] of SURFACES) expect(await relay(method, path), `${method} ${path}`).toBe(200);
  });

  it('refuses POST /hooks/*, /api/health and the SPA with 404, Funnel header or not', async () => {
    await setConfig({ publicEnabled: true, relayEnabled: true, hostname: HOST });
    expect(await relay('POST', '/hooks/x', { ...FUNNEL, 'x-forwarded-for': '1.2.3.4' })).toBe(404);
    expect(await relay('GET', '/api/health')).toBe(404);
    expect(await relay('GET', '/')).toBe(404);
    expect(await relay('POST', '/mcp/')).toBe(404);
  });

  it.each([
    { publicEnabled: true, relayEnabled: false, hostname: HOST },
    { publicEnabled: true, relayEnabled: true, hostname: null },
    { publicEnabled: false, relayEnabled: true, hostname: HOST },
  ])('answers 404 on every surface for %j', async (opts) => {
    await setConfig(opts);
    for (const [method, path] of SURFACES) expect(await relay(method, path), `${method} ${path}`).toBe(404);
  });

  it('still lets an untagged Funnel request reach POST /hooks/*', async () => {
    await setConfig({ publicEnabled: false, relayEnabled: false, hostname: null });
    expect(await funnel('POST', '/hooks/x')).toBe(200);
    expect(await funnel('GET', '/api/health')).toBe(404);
  });
});

describe('remote request gate: the shared-address gateway (PAN-6240)', () => {
  const gateway = (method: string, rawUrl: string, headers: Record<string, string> = {}) =>
    status(relayRequest(method, rawUrl, headers, '198.51.100.7', 'gateway'));

  it('admits every Public MCP surface on a gateway socket while the shared switch is on', async () => {
    await setConfig({ publicEnabled: true, relayEnabled: true, hostname: HOST, shared: true });
    for (const [method, path] of SURFACES) expect(await gateway(method, path), `${method} ${path}`).toBe(200);
  });

  it('answers 404 for /api/health, /hooks/* and the SPA on a gateway socket with the shared switch on', async () => {
    await setConfig({ publicEnabled: true, relayEnabled: true, hostname: HOST, shared: true });
    expect(await gateway('GET', '/api/health')).toBe(404);
    expect(await gateway('POST', '/hooks/x', FUNNEL)).toBe(404);
    expect(await gateway('GET', '/')).toBe(404);
  });

  it('answers 404 on every surface while the shared switch is off, and the relay still admits them', async () => {
    await setConfig({ publicEnabled: true, relayEnabled: true, hostname: HOST, shared: false });
    for (const [method, path] of SURFACES) expect(await gateway(method, path), `${method} ${path}`).toBe(404);
    expect(await relay('POST', '/mcp')).toBe(200);
  });
});
