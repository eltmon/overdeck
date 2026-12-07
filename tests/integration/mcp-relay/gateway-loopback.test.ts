/**
 * PAN-6243 WI-21 (FR-1, FR-2, FR-3, FR-11, NFR-4): the shared address end to end on loopback.
 *
 * The real relay with the gateway on (a test-CA certificate for mcp.overdeck.ai), the real
 * machine (relay service, tunnel client, TLS ingress, OAuth routes, `/mcp`) on a real Node
 * server, and a fake overdeck.ai account service. An MCP SDK client signs in through
 * https://mcp.overdeck.ai: account sign-in, the machine picker, the machine's own approval
 * page proxied by the gateway, then `/mcp` over the machine's tunnel. Turning the shared switch
 * off makes `/mcp` answer 503, and a token sealed for another account is refused with 503.
 * Nothing leaves 127.0.0.1. Real timers: every wait ends on an event or on vi.waitFor.
 */
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { signRelayTicket } from '../../../packages/contracts/src/mcp-relay.ts';
import { fixedControlCert } from '../../../services/mcp-relay/src/control-tls.ts';
import { wrapToken } from '../../../services/mcp-relay/src/gateway/seal.ts';
import { type RunningRelay, startRelay } from '../../../services/mcp-relay/src/relay.ts';
import { makeTestCa, type TestCa } from '../../../services/mcp-relay/test-support/test-ca.ts';
import type { AccountRecord } from '../../../src/lib/account/store.js';
import type { MachineKeyPair } from '../../../src/lib/anywhere/machine-key.js';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const GATEWAY_HOST = 'mcp.overdeck.ai';
const GATEWAY = `https://${GATEWAY_HOST}`;
const HOST_LABEL = 'abcdefghijk2';
const HOST = `${HOST_LABEL}.mcp.overdeck.ai`;
const REDIRECT = 'http://127.0.0.1:53683/callback';
const INTERNAL_TOKEN = 'pan-6243-e2e-internal-token-0123456789';
const ACCOUNT: AccountRecord = {
  v: 1, baseUrl: 'https://account.test', accessToken: `odd_${'f'.repeat(64)}`, deviceId: 'device-1',
  label: 'desk', githubLogin: null, githubId: null, signedInAt: '2026-12-07T00:00:00Z',
};

const original = {
  OVERDECK_HOME: process.env.OVERDECK_HOME,
  OVERDECK_INTERNAL_TOKEN: process.env.OVERDECK_INTERNAL_TOKEN,
  API_PORT: process.env.API_PORT,
  PORT: process.env.PORT,
  DASHBOARD_URL: process.env.DASHBOARD_URL,
};
const home = mkdtempSync(join(tmpdir(), 'pan-6243-e2e-'));
process.env.OVERDECK_HOME = home;
process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
process.env.API_PORT = '3011';
delete process.env.PORT;
delete process.env.DASHBOARD_URL;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests } = await import('../../../src/lib/access-tokens.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../src/lib/internal-token.js');
const { _resetMcpOAuthStoreForTests } = await import('../../../src/lib/mcp/oauth-store.js');
const { createMcpOAuthService } = await import('../../../src/lib/mcp/oauth-service.js');
const { invalidatePublicMcpConfig } = await import('../../../src/lib/mcp/public-mcp.js');
const { _resetRelayCertificateOrdersForTests, RelayCertificateManager } = await import('../../../src/lib/mcp/relay/cert-manager.js');
const { relayCertDir } = await import('../../../src/lib/mcp/relay/cert-store.js');
const { defaultRelaySocketFactories } = await import('../../../src/lib/mcp/relay/tunnel-client.js');
const { McpUsageTelemetry } = await import('../../../src/lib/telemetry/mcp.js');
const { _resetChannelListenerForTests, installChannelListener } = await import('../../../src/dashboard/server/channel-listener.js');
const { makePublicMcpFunnelLayer } = await import('../../../src/dashboard/server/public-mcp-funnel.js');
const { createFixedWindowLimiter } = await import('../../../src/dashboard/server/public-mcp-rate-limit.js');
const { setupRelayIngressGuard } = await import('../../../src/dashboard/server/relay-ingress-guard.js');
const { remoteRequestGateLayer } = await import('../../../src/dashboard/server/remote-request-gate.js');
const { _resetDashboardSessionTokenForTests } = await import('../../../src/dashboard/server/routes/dashboard-auth.js');
const { makeMcpRouteLayer } = await import('../../../src/dashboard/server/routes/mcp.js');
const { issuerFor, makeMcpOAuthRouteLayer } = await import('../../../src/dashboard/server/routes/mcp-oauth.js');
const { makeMcpOAuthAdminRouteLayer } = await import('../../../src/dashboard/server/routes/mcp-oauth-admin.js');
const { makeMcpRelayRouteLayer } = await import('../../../src/dashboard/server/routes/mcp-relay.js');
const { _resetTrustedOriginsForTests } = await import('../../../src/dashboard/server/routes/origin-validation.js');
const { startMcpRelayTunnel, stopMcpRelayTunnel, getMcpRelayTunnelStatus } = await import('../../../src/dashboard/server/services/mcp-relay-service.js');

_resetTrustedOriginsForTests();
_resetInternalTokenCacheForTests();
_resetDashboardSessionTokenForTests();
_resetAccessTokensForTests();
invalidatePublicMcpConfig();

const dh = createRequire(import.meta.url)('noise-handshake/dh') as { generateKeyPair(): MachineKeyPair };

let ca: TestCa;
let relay: RunningRelay;
let scope: Scope.Closeable;
let machinePort: number;
let tap: net.Server;
let tapPort: number;
let account: Server;
let accountPort: number;
const gatewayKey = new Uint8Array(randomBytes(32));
const gatewaySecret = randomBytes(32).toString('base64');
const accountChallenges = new Map<string, string>();

/** A loopback TCP proxy in front of the relay's public port, as in loopback.test.ts. */
function startTap(relayPort: number): Promise<net.Server> {
  const server = net.createServer((client) => {
    const upstream = net.connect(relayPort, '127.0.0.1');
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/**
 * The fake overdeck.ai account service (S-A's contract): the browser start redirects straight
 * back with a code, and the identity endpoint checks the gateway's bearer and the PKCE verifier.
 */
function startAccount(): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://account.invalid');
    if (req.method === 'GET' && url.pathname === '/auth/mcp-gateway') {
      const code = randomBytes(16).toString('hex');
      accountChallenges.set(code, url.searchParams.get('code_challenge') ?? '');
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state')!);
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/mcp-gateway/identity') {
      let text = '';
      req.on('data', (chunk: Buffer) => (text += chunk.toString()));
      req.on('end', () => {
        const form = new URLSearchParams(text);
        const challenge = accountChallenges.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        const ok =
          req.headers.authorization === `Bearer ${gatewaySecret}` &&
          challenge !== undefined &&
          createHash('sha256').update(verifier).digest('base64url') === challenge &&
          form.get('redirect_uri') === `${GATEWAY}/oauth/account-callback`;
        res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok ? { userId: 'user-1', githubLogin: 'tester', email: 'tester@example.test', emailVerified: true } : { error: 'invalid_grant' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** One HTTPS request to the gateway host through the tap, with SNI mcp.overdeck.ai. */
function gatewayRequest(method: string, pathAndQuery: string, headers: Record<string, string> = {}, body?: Buffer | string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: tapPort, path: pathAndQuery, method,
      servername: GATEWAY_HOST, ca: ca.caPem, headers: { host: GATEWAY_HOST, ...headers }, agent: false,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A Fetch API for the SDK: the gateway host goes through the tap; anything else goes direct. */
async function fetchFn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input instanceof URL ? input.toString() : input, init);
  const url = new URL(request.url);
  if (url.hostname !== GATEWAY_HOST) return fetch(request);
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Buffer.from(await request.arrayBuffer());
  const answer = await gatewayRequest(request.method, `${url.pathname}${url.search}`, Object.fromEntries(request.headers.entries()), body);
  const headers = new Headers();
  for (const [name, value] of Object.entries(answer.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const nullBody = answer.status === 204 || answer.status === 302 || answer.status === 303 || answer.status === 304;
  return new Response(nullBody ? null : answer.body, { status: answer.status, headers });
}

const machine = (path: string) => `http://127.0.0.1:${machinePort}${path}`;
const asInternal = { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN };

async function putRelay(body: Record<string, boolean>) {
  const response = await fetch(machine('/api/mcp/relay'), { method: 'PUT', headers: asInternal, body: JSON.stringify(body) });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}

async function getRelay(): Promise<Record<string, unknown>> {
  return await (await fetch(machine('/api/mcp/relay'), { headers: asInternal })).json() as Record<string, unknown>;
}

async function bootMachine(): Promise<number> {
  const service = createMcpOAuthService();
  const app = Layer.mergeAll(
    remoteRequestGateLayer,
    makePublicMcpFunnelLayer({ limiter: createFixedWindowLimiter(), audit: () => {} }),
    makeMcpRouteLayer({
      makeApi: () => ({ request: async () => ({ status: 200, json: [] }) }),
      usage: new McpUsageTelemetry({ enabled: () => false }),
    }),
    makeMcpOAuthRouteLayer({ service, issuerFor }),
    makeMcpOAuthAdminRouteLayer({ service }),
    makeMcpRelayRouteLayer({
      readAccount: async () => ACCOUNT,
      claim: async () => ({ ok: true, hostname: HOST }),
      hostsRelay: () => true,
    }),
  ) as Layer.Layer<never, never, never>;
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => {
    const server = createServer();
    setupRelayIngressGuard(server);
    installChannelListener(server, {
      primary: true,
      localKey: async () => dh.generateKeyPair(),
      isPinnedPeer: () => false,
      takePairing: () => 'unknown',
      onPairingFailure: () => {},
      log: () => {},
    });
    return server;
  }, { host: '127.0.0.1', port: 0 });
  scope = await Effect.runPromise(Scope.make());
  const served = HttpRouter.serve(app, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer));
  const context = await Effect.runPromise(Layer.build(served).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  return address.port;
}

beforeAll(async () => {
  ca = await makeTestCa();
  const controlCert = await ca.issue([CONTROL_HOST]);
  const gatewayCert = await ca.issue([GATEWAY_HOST]);
  account = await startAccount();
  accountPort = (account.address() as net.AddressInfo).port;
  const ticketKey = new Uint8Array(randomBytes(32));
  relay = await startRelay({
    host: '127.0.0.1', port: 0, proxyProtocol: 'off', ticketKey,
    certs: fixedControlCert(controlCert.keyPem, controlCert.certPem),
    log: () => {},
    gateway: {
      hostname: GATEWAY_HOST,
      certs: fixedControlCert(gatewayCert.keyPem, gatewayCert.certPem),
      key: gatewayKey,
      secret: gatewaySecret,
      accountUrl: `http://127.0.0.1:${accountPort}`,
      openaiChallenge: 'challenge-value',
      reviewLogin: null,
      idTokenKeyPath: join(home, 'relay-gateway', 'id-token-key.pem'),
      upstreamCa: ca.caPem,
      fetch,
    },
  });
  machinePort = await bootMachine();
  tap = await startTap(relay.port);
  tapPort = (tap.address() as net.AddressInfo).port;

  await startMcpRelayTunnel({
    readAccount: async () => ACCOUNT,
    fetchTicket: async () => {
      const now = Date.now();
      const ticket = await signRelayTicket(ticketKey, { v: 1, hostname: HOST, userId: 'user-1', deviceId: 'device-1', iat: now - 1_000, exp: now + 600_000 });
      return { ok: true, ticket, hostname: HOST, expiresAt: now + 600_000 };
    },
    ...defaultRelaySocketFactories({ ca: ca.caPem, servername: CONTROL_HOST }),
    env: { OVERDECK_MCP_RELAY_URL: `wss://127.0.0.1:${relay.port}` },
    certificates: ({ hostname, slot, isTunnelOnline }) => new RelayCertificateManager({
      hostname, slot, isTunnelOnline, dir: relayCertDir(), authorityId: 'test-ca',
      loadAuthority: async () => ({ id: 'test-ca', issue: async (name: string) => ca.issue([name]) }),
      log: () => {},
    }),
    environmentIdentity: async () => ({
      v: 1, environmentId: '3f2b8c4e-9a1d-4e6b-8c2f-7d5a1b9e0c34', label: 'Test desk', createdAt: '2026-12-07T00:00:00.000Z',
    }),
  });
  expect(getMcpRelayTunnelStatus().state).toBe('off');
}, 30_000);

afterAll(async () => {
  stopMcpRelayTunnel();
  _resetRelayCertificateOrdersForTests();
  _resetChannelListenerForTests();
  await new Promise<void>((resolve) => tap?.close(() => resolve()));
  await new Promise<void>((resolve) => account?.close(() => resolve()));
  if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
  await relay?.close();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetMcpOAuthStoreForTests();
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  invalidatePublicMcpConfig();
  rmSync(home, { recursive: true, force: true });
});

function decodeHtml(value: string): string {
  return value.replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>');
}

/** Runs the browser part of a sign-in with a cookie jar and returns the redirect to the client. */
async function browserSignIn(authorizationUrl: URL): Promise<URL> {
  let cookie = '';
  const jar = (answer: Answer) => {
    for (const line of answer.headers['set-cookie'] ?? []) {
      const pair = line.split(';')[0]!;
      if (pair.startsWith('__Host-odg_flow=')) cookie = pair.endsWith('=') ? '' : pair;
    }
    return answer;
  };
  const withCookie = (headers: Record<string, string> = {}) => (cookie === '' ? headers : { ...headers, cookie });

  const landing = jar(await gatewayRequest('GET', `${authorizationUrl.pathname}${authorizationUrl.search}`));
  expect(landing.status).toBe(200);
  expect(cookie).not.toBe('');
  const accountHref = decodeHtml(/href="([^"]+)">Continue with overdeck\.ai</.exec(landing.body)![1]!);
  expect(accountHref.startsWith(`http://127.0.0.1:${accountPort}/auth/mcp-gateway?`)).toBe(true);

  const accountAnswer = await fetch(accountHref, { redirect: 'manual' });
  expect(accountAnswer.status).toBe(302);
  const callback = new URL(accountAnswer.headers.get('location')!);
  expect(callback.origin + callback.pathname).toBe(`${GATEWAY}/oauth/account-callback`);
  const flowId = callback.searchParams.get('state')!;

  const picker = jar(await gatewayRequest('GET', `${callback.pathname}${callback.search}`, withCookie()));
  expect(picker.status).toBe(200);
  expect(picker.body).toContain(`value="${HOST_LABEL}" checked`);

  const picked = jar(await gatewayRequest('POST', '/oauth/pick', withCookie({
    'content-type': 'application/x-www-form-urlencoded', origin: GATEWAY,
  }), `flow=${flowId}&machine=${HOST_LABEL}`));
  expect(picked.status).toBe(303);
  expect(picked.headers.location).toBe(`/m/${HOST_LABEL}/oauth/mcp/authorize?flow=${flowId}`);

  const page = jar(await gatewayRequest('GET', picked.headers.location!, withCookie()));
  expect(page.status).toBe(200);
  expect(page.body).toContain('This sign-in comes through the shared address mcp.overdeck.ai.');
  const approvalCode = /class="code">([A-Z]{4}-[A-Z]{4})</.exec(page.body)?.[1];
  expect(approvalCode).toBeDefined();

  // PAN-6231: the list does not show the code; the operator types the code read off the page.
  const { approvals } = await (await fetch(machine('/api/mcp-oauth/approvals'), { headers: asInternal })).json() as { approvals: Array<{ id: string; sharedAddress: boolean }> };
  expect(approvals).toHaveLength(1);
  const approval = approvals[0]!;
  expect(approval.sharedAddress).toBe(true);
  const decided = await fetch(machine(`/api/mcp-oauth/approvals/${approval.id}`), {
    method: 'POST', headers: asInternal, body: JSON.stringify({ decision: 'approve', level: 'read', code: approvalCode }),
  });
  expect(decided.status).toBe(200);

  // The page's relative poll `./authorize/status` resolves to the gateway's status proxy.
  const status = await gatewayRequest('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize/status?request=${approval.id}`, withCookie());
  expect(status.status).toBe(200);
  const polled = JSON.parse(status.body) as { status: string; redirect: string };
  expect(polled.status).toBe('approved');
  const machineCallback = new URL(polled.redirect);
  expect(machineCallback.origin + machineCallback.pathname).toBe(`${GATEWAY}/oauth/machine-callback`);

  const back = jar(await gatewayRequest('GET', `${machineCallback.pathname}${machineCallback.search}`, withCookie()));
  expect(back.status).toBe(302);
  return new URL(back.headers.location!);
}

function postMcp(accessToken: string, body: unknown): Promise<Response> {
  return fetchFn(`${GATEWAY}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  });
}

describe('the shared address through the relay gateway, loopback end to end (PAN-6243)', () => {
  it('signs in through mcp.overdeck.ai, calls /mcp, and refuses after the switch goes off', { timeout: 60_000 }, async () => {
    const enabled = await putRelay({ enabled: true, shared: true });
    expect(enabled.status).toBe(200);
    await vi.waitFor(async () => {
      const relayStatus = await getRelay();
      expect(relayStatus.state).toBe('online');
      expect(relayStatus.sharedAvailable).toBe(true);
    }, { timeout: 20_000, interval: 100 });
    // The machine's own certificate must exist before the gateway's TLS client reaches it.
    await vi.waitFor(() => expect(existsSync(join(home, 'mcp-relay', 'cert.pem'))).toBe(true), { timeout: 20_000, interval: 100 });
    expect(relay.tunnelCount()).toBe(1);

    const challenge = await gatewayRequest('GET', '/.well-known/openai-apps-challenge');
    expect(challenge.body).toBe('challenge-value');

    const metadata = await discoverAuthorizationServerMetadata(GATEWAY, { fetchFn });
    if (!metadata) throw new Error('no authorization server metadata');
    expect(metadata.issuer).toBe(GATEWAY);
    const clientInformation = await registerClient(GATEWAY, { metadata, clientMetadata: { redirect_uris: [REDIRECT], client_name: 'pan-6243-e2e' }, fetchFn });
    expect(clientInformation.client_id.startsWith('odgc_')).toBe(true);
    const { authorizationUrl, codeVerifier } = await startAuthorization(GATEWAY, {
      metadata, clientInformation, redirectUrl: REDIRECT, scope: 'openid email read', state: 'client-state-1',
    });

    const redirect = await browserSignIn(authorizationUrl);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('client-state-1');
    expect(redirect.searchParams.get('iss')).toBe(GATEWAY);
    const code = redirect.searchParams.get('code')!;

    const tokens = await exchangeAuthorization(GATEWAY, { metadata, clientInformation, authorizationCode: code, codeVerifier, redirectUri: REDIRECT, fetchFn });
    expect(tokens.access_token.startsWith('odga_')).toBe(true);
    expect(tokens.refresh_token?.startsWith('odgr_')).toBe(true);
    expect(tokens.scope).toBe('openid email read');

    // The id_token verifies against the gateway's JWKS and names this client as audience.
    const idToken = tokens.id_token!;
    const [header, payload, signature] = idToken.split('.') as [string, string, string];
    const { keys } = JSON.parse((await gatewayRequest('GET', '/oauth/jwks')).body) as { keys: Array<Record<string, string>> };
    const jwk = keys.find((key) => key.kid === (JSON.parse(Buffer.from(header, 'base64url').toString()) as { kid: string }).kid)!;
    const valid = verify('sha256', Buffer.from(`${header}.${payload}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
    expect(valid).toBe(true);
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject({ iss: GATEWAY, sub: 'user-1', aud: clientInformation.client_id, email: 'tester@example.test' });

    const initialize = await postMcp(tokens.access_token, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pan-6243-e2e', version: '1.0.0' } },
    });
    expect(initialize.status).toBe(200);
    expect((await initialize.json() as { result: { serverInfo: unknown } }).result.serverInfo).toBeDefined();
    const listed = await postMcp(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(listed.status).toBe(200);
    expect((await listed.json() as { result: { tools: unknown[] } }).result.tools.length).toBeGreaterThan(0);

    const userinfo = await gatewayRequest('GET', '/oauth/userinfo', { authorization: `Bearer ${tokens.access_token}` });
    expect(JSON.parse(userinfo.body)).toMatchObject({ sub: 'user-1', email: 'tester@example.test', email_verified: true });

    const signIns = await (await fetch(machine('/api/mcp-oauth/sign-ins'), { headers: asInternal })).json() as { signIns: Array<Record<string, unknown>> };
    expect(signIns.signIns.some((row) => row.sharedAddress === true)).toBe(true);

    // Another account's token for the same machine: refused before any machine fetch.
    const foreign = wrapToken(gatewayKey, 'access', {
      label: HOST_LABEL, uid: 'user-2', em: 'other@example.test', lg: 'other', mc: 'odc_x', cid: 'a'.repeat(22), oi: 0,
    }, `odk_${randomBytes(24).toString('base64url')}`);
    const refused = await postMcp(foreign, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('30');
    expect((await refused.json() as { error: { message: string } }).error.message).toBe(
      'The Overdeck machine for this sign-in belongs to another overdeck.ai account.',
    );

    // The shared switch off: the next hello declares nothing, and /mcp answers 503, never 401.
    expect((await putRelay({ shared: false })).status).toBe(200);
    await vi.waitFor(async () => {
      const answer = await postMcp(tokens.access_token, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
      expect(answer.status).toBe(503);
      expect(answer.headers.get('retry-after')).toBe('30');
      expect((await answer.json() as { error: { message: string } }).error.message).toContain('is not reachable through mcp.overdeck.ai');
    }, { timeout: 20_000, interval: 250 });
  });
});
