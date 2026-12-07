/**
 * PAN-5494 WI-7 (FR-8, D-12): Public MCP through the overdeck.ai relay, end to end on loopback.
 *
 * The real relay (S-B) with a test-CA control certificate, the real relay service (S-C) with
 * the tunnel client, the TLS ingress and a real certificate manager whose CA is the test CA
 * (S-D), and the real request gate, OAuth routes, `/mcp` and `/api/mcp/relay` (S-E) on a real
 * Node server. A bot client signs in and calls `/mcp` through a tap that records every byte
 * the relay forwards. The test proves the relay saw only ciphertext and never held the
 * hostname's key. Nothing leaves 127.0.0.1; no real CA, DNS or account service is used.
 * Real timers: every wait ends on an event or on vi.waitFor.
 */
import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type tls from 'node:tls';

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
import type { LogEvent, LogFields } from '../../../services/mcp-relay/src/log.ts';
import { type RunningRelay, startRelay } from '../../../services/mcp-relay/src/relay.ts';
import { makeTestCa, type IssuedCert, type TestCa } from '../../../services/mcp-relay/test-support/test-ca.ts';
import type { AccountRecord } from '../../../src/lib/account/store.js';
import type { MachineKeyPair } from '../../../src/lib/anywhere/machine-key.js';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const MARKER = 'pan-5494-e2e-marker-7f3a';
const REDIRECT = 'http://127.0.0.1:53682/callback';
const INTERNAL_TOKEN = 'pan-5494-e2e-internal-token-0123456789';
const ACCOUNT: AccountRecord = {
  v: 1, baseUrl: 'https://account.test', accessToken: `odd_${'e'.repeat(64)}`, deviceId: 'device-1',
  label: 'desk', githubLogin: null, githubId: null, signedInAt: '2026-12-03T00:00:00Z',
};

const original = {
  OVERDECK_HOME: process.env.OVERDECK_HOME,
  OVERDECK_INTERNAL_TOKEN: process.env.OVERDECK_INTERNAL_TOKEN,
  API_PORT: process.env.API_PORT,
  PORT: process.env.PORT,
  DASHBOARD_URL: process.env.DASHBOARD_URL,
};
const home = mkdtempSync(join(tmpdir(), 'pan-5494-e2e-'));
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
let controlCert: IssuedCert;
let relay: RunningRelay;
let scope: Scope.Closeable;
let machinePort: number;
let tap: net.Server;
let tapPort: number;
const captured: Buffer[] = [];
const peerFingerprints: string[] = [];
const relayLog: Array<{ event: LogEvent; fields?: LogFields }> = [];

/** The tap: a loopback TCP proxy in front of the relay's public port that records both directions. */
function startTap(relayPort: number): Promise<net.Server> {
  const server = net.createServer((client) => {
    const upstream = net.connect(relayPort, '127.0.0.1');
    client.on('data', (chunk: Buffer) => { captured.push(Buffer.from(chunk)); });
    upstream.on('data', (chunk: Buffer) => { captured.push(Buffer.from(chunk)); });
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** A Fetch API for the bot: `https://HOST/...` goes through the tap and the relay; loopback http goes direct. */
async function fetchFn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input instanceof URL ? input.toString() : input, init);
  const url = new URL(request.url);
  if (url.hostname !== HOST) return fetch(request);
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Buffer.from(await request.arrayBuffer());
  const headers: Record<string, string> = Object.fromEntries(request.headers.entries());
  headers.host = HOST;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: tapPort, path: `${url.pathname}${url.search}`, method: request.method,
      servername: HOST, ca: ca.caPem, headers, agent: false,
    }, (res) => {
      peerFingerprints.push((res.socket as tls.TLSSocket).getPeerCertificate().fingerprint256);
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const out = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) out.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const status = res.statusCode ?? 0;
        const nullBody = status === 204 || status === 302 || status === 304;
        resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, headers: out }));
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const machine = (path: string) => `http://127.0.0.1:${machinePort}${path}`;
const asInternal = { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN };

async function putRelay(enabled: boolean) {
  const response = await fetch(machine('/api/mcp/relay'), { method: 'PUT', headers: asInternal, body: JSON.stringify({ enabled }) });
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
  controlCert = await ca.issue([CONTROL_HOST]);
  const ticketKey = new Uint8Array(randomBytes(32));
  relay = await startRelay({
    host: '127.0.0.1', port: 0, proxyProtocol: 'off', ticketKey,
    certs: fixedControlCert(controlCert.keyPem, controlCert.certPem),
    log: (event, fields) => { relayLog.push({ event, fields }); },
  });
  machinePort = await bootMachine();
  tap = await startTap(relay.port);
  tapPort = (tap.address() as net.AddressInfo).port;

  // Seed the relay service the way boot does, while the relay is still off.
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
  });
  expect(getMcpRelayTunnelStatus().state).toBe('off');
}, 20_000);

afterAll(async () => {
  stopMcpRelayTunnel();
  _resetRelayCertificateOrdersForTests();
  _resetChannelListenerForTests();
  await new Promise<void>((resolve) => tap?.close(() => resolve()));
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

/** Discover, register, authorize, approve as the operator over loopback, and exchange the code; all bot calls go through the relay. */
async function signIn(): Promise<string> {
  const issuer = `https://${HOST}`;
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  if (!metadata) throw new Error('no authorization server metadata');
  expect(metadata.issuer).toBe(issuer);
  const clientInformation = await registerClient(issuer, { metadata, clientMetadata: { redirect_uris: [REDIRECT], client_name: 'pan-5494-e2e' }, fetchFn });
  const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata, clientInformation, redirectUrl: REDIRECT, scope: 'read' });

  const page = await fetchFn(authorizationUrl);
  expect(page.status).toBe(200);
  const approvalCode = /class="code">([A-Z]{4}-[A-Z]{4})</.exec(await page.text())?.[1];
  expect(approvalCode).toBeDefined();

  // PAN-6231: the list never carries the code; approve the one pending sign-in with the code the page showed.
  const { approvals } = await (await fetch(machine('/api/mcp-oauth/approvals'), { headers: asInternal })).json() as { approvals: Array<{ id: string }> };
  const approval = approvals[0]!;
  const decided = await fetch(machine(`/api/mcp-oauth/approvals/${approval.id}`), {
    method: 'POST', headers: asInternal, body: JSON.stringify({ decision: 'approve', level: 'read', code: approvalCode }),
  });
  expect(decided.status).toBe(200);

  const status = await (await fetchFn(`${issuer}/oauth/mcp/authorize/status?request=${approval.id}`)).json() as { status: string; redirect: string };
  expect(status.status).toBe('approved');
  const code = new URL(status.redirect).searchParams.get('code')!;
  const tokens = await exchangeAuthorization(issuer, { metadata, clientInformation, authorizationCode: code, codeVerifier, redirectUri: REDIRECT, fetchFn });
  return tokens.access_token;
}

function postMcp(accessToken: string, body: unknown): Promise<Response> {
  return fetchFn(`https://${HOST}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  });
}

describe('Public MCP through the overdeck.ai relay, loopback end to end (PAN-5494)', () => {
  it('signs in and calls /mcp through the relay, which sees only ciphertext', { timeout: 30_000 }, async () => {
    const enabled = await putRelay(true);
    expect(enabled.status).toBe(200);
    expect(enabled.json).toMatchObject({ enabled: true, hostname: HOST, url: `https://${HOST}/mcp` });
    await vi.waitFor(async () => expect((await getRelay()).state).toBe('online'), { timeout: 20_000, interval: 100 });

    const accessToken = await signIn();

    const initialize = await postMcp(accessToken, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: MARKER, version: '1.0.0' } },
    });
    expect(initialize.status).toBe(200);
    expect((await initialize.json() as { result: { serverInfo: unknown } }).result.serverInfo).toBeDefined();
    const listed = await postMcp(accessToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(listed.status).toBe(200);
    expect((await listed.json() as { result: { tools: unknown[] } }).result.tools.length).toBeGreaterThan(0);

    // What the relay forwarded: the cleartext SNI, and nothing of the HTTP or MCP layer.
    const forwarded = Buffer.concat(captured);
    expect(forwarded.includes(Buffer.from(HOST, 'ascii'))).toBe(true);
    for (const secret of [MARKER, 'tools/list', 'jsonrpc', 'Bearer', accessToken]) {
      expect(forwarded.includes(Buffer.from(secret, 'utf8')), secret === accessToken ? 'access token' : secret).toBe(false);
    }

    // TLS ended on the machine: every response came with the machine's own certificate.
    const machineCert = new X509Certificate(readFileSync(join(home, 'mcp-relay', 'cert.pem'), 'utf8'));
    const controlFingerprint = new X509Certificate(controlCert.certPem).fingerprint256;
    expect(peerFingerprints.length).toBeGreaterThan(0);
    for (const fingerprint of peerFingerprints) {
      expect(fingerprint).toBe(machineCert.fingerprint256);
      expect(fingerprint).not.toBe(controlFingerprint);
    }
    expect(new X509Certificate(controlCert.certPem).subjectAltName).not.toContain(HOST);
    expect(relayLog.some((entry) => entry.event === 'tunnel_open' && entry.fields?.hostname === HOST)).toBe(true);
    await vi.waitFor(() => expect(relayLog.some((entry) => entry.event === 'stream_end' && entry.fields?.hostname === HOST)).toBe(true), { timeout: 5_000 });

    const disabled = await putRelay(false);
    expect(disabled.status).toBe(200);
    expect(disabled.json).toMatchObject({ enabled: false, state: 'off' });
    await vi.waitFor(() => expect(relay.tunnelCount()).toBe(0), { timeout: 5_000 });
  });
});
