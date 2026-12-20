/**
 * PAN-6363 WI-7: bot tasks end to end through the overdeck.ai relay, on loopback.
 *
 * The harness of `loopback.test.ts` (the real relay with a test-CA control certificate, the real
 * relay service and TLS ingress, the real request gate, OAuth routes and `/mcp`), plus the bot
 * task routes and the file link route over one `createBotTaskService`. The MCP route proxies each
 * tool call to this machine's own routes over loopback with the caller's token, as the dashboard
 * does. A conversation's agent token sends a task with a 1 MiB file over local `/mcp`; bot A,
 * signed in through the relay at the "Can message" level, lists, claims, downloads through the
 * relay and reports; bot B is refused everywhere. The service's clock is injected, so expiry
 * needs no real wait; real timers only for socket events (vi.waitFor).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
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
import { type RunningRelay, startRelay } from '../../../services/mcp-relay/src/relay.ts';
import { makeTestCa, type IssuedCert, type TestCa } from '../../../services/mcp-relay/test-support/test-ca.ts';
import type { AccountRecord } from '../../../src/lib/account/store.js';
import type { MachineKeyPair } from '../../../src/lib/anywhere/machine-key.js';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const HOST = 'abcdefghijk3.mcp.overdeck.ai';
const REDIRECT = 'http://127.0.0.1:53682/callback';
const INTERNAL_TOKEN = 'pan-6363-e2e-internal-token-0123456789';
const CONVERSATION = 'video-chat';
const HOUR = 3_600_000;
const ACCOUNT: AccountRecord = {
  v: 1, baseUrl: 'https://account.test', accessToken: `odd_${'f'.repeat(64)}`, deviceId: 'device-1',
  label: 'desk', githubLogin: null, githubId: null, signedInAt: '2026-12-03T00:00:00Z',
};

const original = {
  OVERDECK_HOME: process.env.OVERDECK_HOME,
  OVERDECK_INTERNAL_TOKEN: process.env.OVERDECK_INTERNAL_TOKEN,
  API_PORT: process.env.API_PORT,
  PORT: process.env.PORT,
  DASHBOARD_URL: process.env.DASHBOARD_URL,
};
const home = mkdtempSync(join(tmpdir(), 'pan-6363-e2e-'));
const workspace = mkdtempSync(join(tmpdir(), 'pan-6363-e2e-workspace-'));
process.env.OVERDECK_HOME = home;
process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
process.env.API_PORT = '3011';
delete process.env.PORT;
delete process.env.DASHBOARD_URL;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../src/lib/access-tokens.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../src/lib/internal-token.js');
const { resolveSendFile } = await import('../../../src/lib/bot-tasks/files.js');
const { createFetchDashboardApi } = await import('../../../src/lib/mcp/dashboard-api.js');
const { AGENT_TOKEN_SCOPES } = await import('../../../src/lib/mcp/agent-token.js');
const { _resetMcpOAuthStoreForTests } = await import('../../../src/lib/mcp/oauth-store.js');
const { createMcpOAuthService } = await import('../../../src/lib/mcp/oauth-service.js');
const { invalidatePublicMcpConfig } = await import('../../../src/lib/mcp/public-mcp.js');
const { _resetRelayCertificateOrdersForTests, RelayCertificateManager } = await import('../../../src/lib/mcp/relay/cert-manager.js');
const { relayCertDir } = await import('../../../src/lib/mcp/relay/cert-store.js');
const { defaultRelaySocketFactories } = await import('../../../src/lib/mcp/relay/tunnel-client.js');
const { closeOverdeckDatabase } = await import('../../../src/lib/overdeck/infra.js');
const { McpUsageTelemetry } = await import('../../../src/lib/telemetry/mcp.js');
const { _resetChannelListenerForTests, installChannelListener } = await import('../../../src/dashboard/server/channel-listener.js');
const { makePublicMcpFunnelLayer } = await import('../../../src/dashboard/server/public-mcp-funnel.js');
const { createFixedWindowLimiter } = await import('../../../src/dashboard/server/public-mcp-rate-limit.js');
const { setupRelayIngressGuard } = await import('../../../src/dashboard/server/relay-ingress-guard.js');
const { remoteRequestGateLayer } = await import('../../../src/dashboard/server/remote-request-gate.js');
const { makeBotTaskFileRouteLayer } = await import('../../../src/dashboard/server/routes/bot-task-file.js');
const { makeBotTasksRouteLayer } = await import('../../../src/dashboard/server/routes/bot-tasks.js');
const { _resetDashboardSessionTokenForTests } = await import('../../../src/dashboard/server/routes/dashboard-auth.js');
const { makeMcpRouteLayer } = await import('../../../src/dashboard/server/routes/mcp.js');
const { issuerFor, makeMcpOAuthRouteLayer } = await import('../../../src/dashboard/server/routes/mcp-oauth.js');
const { makeMcpOAuthAdminRouteLayer } = await import('../../../src/dashboard/server/routes/mcp-oauth-admin.js');
const { makeMcpRelayRouteLayer } = await import('../../../src/dashboard/server/routes/mcp-relay.js');
const { _resetTrustedOriginsForTests } = await import('../../../src/dashboard/server/routes/origin-validation.js');
const { createBotTaskService } = await import('../../../src/dashboard/server/services/bot-tasks.js');
const { startMcpRelayTunnel, stopMcpRelayTunnel } = await import('../../../src/dashboard/server/services/mcp-relay-service.js');

_resetTrustedOriginsForTests();
_resetInternalTokenCacheForTests();
_resetDashboardSessionTokenForTests();
_resetAccessTokensForTests();
invalidatePublicMcpConfig();

const dh = createRequire(import.meta.url)('noise-handshake/dh') as { generateKeyPair(): MachineKeyPair };
const FILE_BYTES = randomBytes(1024 * 1024);
writeFileSync(join(workspace, 'launch.mp4'), FILE_BYTES);

let ca: TestCa;
let controlCert: IssuedCert;
let relay: RunningRelay;
let scope: Scope.Closeable;
let machinePort: number;
let now = Date.now();
const sendConversationMessage = vi.fn(async (_name: string, _message: string) => ({ status: 202, body: { ok: true } }));
const oauthService = createMcpOAuthService();
const botTasks = createBotTaskService({
  now: () => now,
  listSignIns: () => oauthService.listSignIns(),
  publicBase: () => `https://${HOST}`,
  overdeckHome: () => home,
  emitActivity: () => {},
  getAgentState: () => null,
  getConversationByName: (name) => (name === CONVERSATION ? { cwd: workspace, tmuxSession: `conv-${CONVERSATION}`, issueId: null } : null),
  getConversationByAgentId: (id) => (id === CONVERSATION || id === `conv-${CONVERSATION}` ? { name: CONVERSATION } : null),
  resolveFile: resolveSendFile,
  machineLabel: async () => 'desk',
  pendingInputKinds: async () => [],
  sendConversationMessage,
  messageAgent: async () => ({ delivered: true, queuedToMail: false }),
});

/** A Fetch API for a bot: `https://HOST/...` goes through the relay; loopback http goes direct. */
async function fetchFn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input instanceof URL ? input.toString() : input, init);
  const url = new URL(request.url);
  if (url.hostname !== HOST) return fetch(request);
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Buffer.from(await request.arrayBuffer());
  const headers: Record<string, string> = Object.fromEntries(request.headers.entries());
  headers.host = HOST;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: relay.port, path: `${url.pathname}${url.search}`, method: request.method,
      servername: HOST, ca: ca.caPem, headers, agent: false,
    }, (res) => {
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

async function bootMachine(): Promise<number> {
  const app = Layer.mergeAll(
    remoteRequestGateLayer,
    makePublicMcpFunnelLayer({ limiter: createFixedWindowLimiter(), audit: () => {} }),
    makeMcpRouteLayer({
      // Tools proxy this machine's own routes with the caller's token, as the dashboard does.
      makeApi: (token: string) => createFetchDashboardApi({ baseUrl: machine(''), token }),
      usage: new McpUsageTelemetry({ enabled: () => false }),
    }),
    makeMcpOAuthRouteLayer({ service: oauthService, issuerFor }),
    makeMcpOAuthAdminRouteLayer({ service: oauthService }),
    makeMcpRelayRouteLayer({
      readAccount: async () => ACCOUNT,
      claim: async () => ({ ok: true, hostname: HOST }),
      hostsRelay: () => true,
    }),
    makeBotTasksRouteLayer(botTasks),
    makeBotTaskFileRouteLayer(botTasks),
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
    log: () => {},
  });
  machinePort = await bootMachine();
  await startMcpRelayTunnel({
    readAccount: async () => ACCOUNT,
    fetchTicket: async () => {
      const at = Date.now();
      const ticket = await signRelayTicket(ticketKey, { v: 1, hostname: HOST, userId: 'user-1', deviceId: 'device-1', iat: at - 1_000, exp: at + 600_000 });
      return { ok: true, ticket, hostname: HOST, expiresAt: at + 600_000 };
    },
    ...defaultRelaySocketFactories({ ca: ca.caPem, servername: CONTROL_HOST }),
    env: { OVERDECK_MCP_RELAY_URL: `wss://127.0.0.1:${relay.port}` },
    certificates: ({ hostname, slot, isTunnelOnline }) => new RelayCertificateManager({
      hostname, slot, isTunnelOnline, dir: relayCertDir(), authorityId: 'test-ca',
      loadAuthority: async () => ({ id: 'test-ca', issue: async (name: string) => ca.issue([name]) }),
      log: () => {},
    }),
  });
}, 20_000);

afterAll(async () => {
  stopMcpRelayTunnel();
  _resetRelayCertificateOrdersForTests();
  _resetChannelListenerForTests();
  if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
  await relay?.close();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetMcpOAuthStoreForTests();
  closeOverdeckDatabase();
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  invalidatePublicMcpConfig();
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

/** A bot signs in through the relay; the operator approves it at the "Can message" level over loopback. */
async function signInBot(clientName: string): Promise<{ accessToken: string; clientId: string }> {
  const issuer = `https://${HOST}`;
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  if (!metadata) throw new Error('no authorization server metadata');
  const clientInformation = await registerClient(issuer, { metadata, clientMetadata: { redirect_uris: [REDIRECT], client_name: clientName }, fetchFn });
  const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata, clientInformation, redirectUrl: REDIRECT, scope: 'message' });
  const page = await fetchFn(authorizationUrl);
  expect(page.status).toBe(200);
  const approvalCode = /class="code">([A-Z]{4}-[A-Z]{4})</.exec(await page.text())?.[1];
  expect(approvalCode).toBeDefined();
  const { approvals } = await (await fetch(machine('/api/mcp-oauth/approvals'), { headers: asInternal })).json() as { approvals: Array<{ id: string }> };
  const approval = approvals[0]!;
  const decided = await fetch(machine(`/api/mcp-oauth/approvals/${approval.id}`), {
    method: 'POST', headers: asInternal, body: JSON.stringify({ decision: 'approve', level: 'message', code: approvalCode }),
  });
  expect(decided.status).toBe(200);
  const status = await (await fetchFn(`${issuer}/oauth/mcp/authorize/status?request=${approval.id}`)).json() as { status: string; redirect: string };
  expect(status.status).toBe('approved');
  const code = new URL(status.redirect).searchParams.get('code')!;
  const tokens = await exchangeAuthorization(issuer, { metadata, clientInformation, authorizationCode: code, codeVerifier, redirectUri: REDIRECT, fetchFn });
  return { accessToken: tokens.access_token, clientId: clientInformation.client_id };
}

let rpcId = 0;

/** One MCP tools/call, through the relay for a bot (`https://HOST/mcp`) or locally for an agent. */
async function callTool(url: string, token: string, name: string, args: Record<string, unknown> = {}) {
  rpcId += 1;
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const { result } = await response.json() as { result: { isError?: boolean; content: Array<{ type: string; text: string }> } };
  const text = result.content[0]?.text ?? '';
  return { isError: result.isError === true, text, json: () => JSON.parse(text) as Record<string, any> };
}

const relayMcp = `https://${HOST}/mcp`;

describe('bot tasks through the overdeck.ai relay, loopback end to end (PAN-6363)', () => {
  it('a conversation hands bot A a file; A lists, claims, downloads and reports; B is refused; links expire', { timeout: 60_000 }, async () => {
    const enabled = await fetch(machine('/api/mcp/relay'), { method: 'PUT', headers: asInternal, body: JSON.stringify({ enabled: true }) });
    expect(enabled.status).toBe(200);
    await vi.waitFor(async () => {
      const relayState = await (await fetch(machine('/api/mcp/relay'), { headers: asInternal })).json() as { state: string };
      expect(relayState.state).toBe('online');
    }, { timeout: 20_000, interval: 100 });

    const botA = await signInBot('pan-6363-bot-a');
    const botB = await signInBot('pan-6363-bot-b');
    const { token: conversationToken } = await createAccessToken({
      name: `${CONVERSATION} agent token`, scopes: [...AGENT_TOKEN_SCOPES.conversation], kind: 'token',
      agentId: CONVERSATION, agentKind: 'conversation', role: 'conversation',
    });
    const localMcp = machine('/mcp');

    // The conversation sends over local /mcp, with a 1 MiB file from its cwd.
    const sent = await callTool(localMcp, conversationToken, 'send_bot_task', { bot: botA.clientId, text: 'Post the launch video.', files: ['launch.mp4'] });
    expect(sent.isError, sent.text).toBe(false);
    const taskId = sent.json().task.id as string;

    // ac1: A sees exactly that task; its claim gives a link on the relay address.
    const listed = await callTool(relayMcp, botA.accessToken, 'list_bot_tasks');
    expect(listed.isError, listed.text).toBe(false);
    expect(listed.json().tasks.map((task: { id: string }) => task.id)).toEqual([taskId]);
    const claimed = await callTool(relayMcp, botA.accessToken, 'claim_bot_task', { taskId });
    expect(claimed.isError, claimed.text).toBe(false);
    const fileUrl = claimed.json().task.files[0].url as string;
    expect(fileUrl.startsWith(`https://${HOST}/mcp/bot-file?t=`)).toBe(true);

    // ac3: B sees nothing, cannot claim or report A's task, and its bearer cannot fetch A's link.
    expect((await callTool(relayMcp, botB.accessToken, 'list_bot_tasks')).json().tasks).toEqual([]);
    const bClaim = await callTool(relayMcp, botB.accessToken, 'claim_bot_task', { taskId });
    expect(bClaim.isError).toBe(true);
    expect(bClaim.text).toContain('HTTP 404');
    const bReport = await callTool(relayMcp, botB.accessToken, 'report_bot_task', { taskId, status: 'failed', reason: 'not mine' });
    expect(bReport.isError).toBe(true);
    expect(bReport.text).toContain('HTTP 404');
    expect((await fetchFn(fileUrl, { headers: { authorization: `Bearer ${botB.accessToken}` } })).status).toBe(404);

    // ac2: A downloads the exact bytes through the relay, reports, and the sender gets the links.
    const downloaded = await fetchFn(fileUrl);
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(FILE_BYTES)).toBe(true);
    const links = ['https://youtu.be/launch', 'https://x.com/op/status/42'];
    const reported = await callTool(relayMcp, botA.accessToken, 'report_bot_task', { taskId, status: 'done', text: 'Posted.', links });
    expect(reported.isError, reported.text).toBe(false);
    expect(sendConversationMessage).toHaveBeenCalledTimes(1);
    const [target, envelope] = sendConversationMessage.mock.calls[0]!;
    expect(target).toBe(CONVERSATION);
    for (const link of links) expect(envelope).toContain(link);
    expect((await fetchFn(fileUrl)).status).toBe(404);

    // ac4: a one-hour task's link stops working once the clock passes its expiry.
    const short = await callTool(localMcp, conversationToken, 'send_bot_task', { bot: botA.clientId, text: 'Quick one.', files: ['launch.mp4'], expiresInHours: 1 });
    const shortId = short.json().task.id as string;
    const shortUrl = (await callTool(relayMcp, botA.accessToken, 'claim_bot_task', { taskId: shortId })).json().task.files[0].url as string;
    expect((await fetchFn(shortUrl, { headers: { range: 'bytes=0-9' } })).status).toBe(206);
    now += 2 * HOUR;
    expect((await fetchFn(shortUrl)).status).toBe(404);
    const row = await (await fetch(machine(`/api/bot-tasks/${shortId}`), { headers: asInternal })).json() as { task: { status: string } };
    expect(row.task.status).toBe('expired');
  });
});
