/**
 * PAN-5754 WI-9 (D-6): the agent socket serves the dashboard HTTP app, and a request on it
 * passes the remote request gate only with a credential — never as a trusted local caller.
 */
import { request as httpRequest, createServer, type Server } from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { MachineKeyPair } from '../../../lib/anywhere/machine-key.js';

const _require = createRequire(import.meta.url);
const dh = _require('noise-handshake/dh') as { generateKeyPair(): MachineKeyPair };

const originalHome = process.env.OVERDECK_HOME;
const home = await mkdtemp(join(tmpdir(), 'pan-5754-agent-socket-'));
process.env.OVERDECK_HOME = home;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../lib/access-tokens.js');
const { _resetDashboardSessionTokenForTests } = await import('../routes/dashboard-auth.js');
const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { _resetChannelListenerForTests, installChannelListener } = await import('../channel-listener.js');
const { jsonResponse } = await import('../http-helpers.js');
const { installAgentApiSocket } = await import('../agent-api-socket.js');

const socketPath = join(home, 'agent-api', 'dashboard.sock');
let scope: Scope.Closeable;
let port: number;
let closeSocket: () => Promise<void>;

function get(target: { socketPath: string } | { port: number }, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ ...target, ...('port' in target ? { host: '127.0.0.1' } : {}), path, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  const routes = Layer.mergeAll(
    remoteRequestGateLayer,
    HttpRouter.add('GET', '/api/agents', Effect.succeed(jsonResponse({ agents: [] }))),
    // An allowlisted stub (PAN-6231): used to prove an agent token is served, since /api/agents is
    // now fenced off an isolated token by deny-by-default.
    HttpRouter.add('GET', '/api/plan-usage', Effect.succeed(jsonResponse({ ok: true }))),
    HttpRouter.add('GET', '/events/stream', Effect.succeed(jsonResponse({ stream: true }))),
  );
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => {
    const nodeServer: Server = createServer();
    installChannelListener(nodeServer, {
      primary: true,
      localKey: async () => dh.generateKeyPair(),
      isPinnedPeer: () => false,
      takePairing: () => 'unknown',
      onPairingFailure: () => undefined,
    });
    return nodeServer;
  }, { host: '127.0.0.1', port: 0 });
  scope = await Effect.runPromise(Scope.make());
  const app = HttpRouter.serve(routes, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer));
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  port = address.port;
  closeSocket = await installAgentApiSocket(socketPath);
});

afterAll(async () => {
  await closeSocket?.();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  _resetChannelListenerForTests();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('agent socket (PAN-5754 D-6)', () => {
  it('creates a 0600 socket in a 0700 directory', async () => {
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, 'agent-api'))).mode & 0o777).toBe(0o700);
  });

  it('refuses an uncredentialed request with 401, where the same request over loopback TCP is trusted', async () => {
    expect((await get({ socketPath }, '/api/agents')).status).toBe(401);
    expect((await get({ port }, '/api/agents')).status).toBe(200);
  });

  it('serves a request that carries an agent token', async () => {
    // Uses an allowlisted GET as a stand-in for "an agent token authenticates over the socket".
    // /api/agents is no longer the right stand-in: an isolated agent token is fenced off it by
    // deny-by-default (PAN-6231), which the dedicated fence tests cover.
    const { token } = await createAccessToken({ name: 'agent:work:agent-pan-1', kind: 'token', scopes: ['read:state'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
    const response = await get({ socketPath }, '/api/plan-usage', { authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true });
  });

  it('does not accept the shared events token, which works over TCP (PAN-7023)', async () => {
    const before = process.env.OVERDECK_EVENTS_TOKEN;
    const shared = ['shared', 'events', 'token'].join('-');
    process.env.OVERDECK_EVENTS_TOKEN = shared;
    const headers = { authorization: `Bearer ${shared}` };
    try {
      expect((await get({ socketPath }, '/events/stream', headers)).status).toBe(403);
      expect((await get({ port }, '/events/stream', headers)).status).toBe(200);
    } finally {
      if (before === undefined) delete process.env.OVERDECK_EVENTS_TOKEN;
      else process.env.OVERDECK_EVENTS_TOKEN = before;
    }
  });

  it('does not take over a socket another process already serves', async () => {
    const close = await installAgentApiSocket(socketPath);
    await close();
    expect((await get({ socketPath }, '/api/agents')).status).toBe(401);
  });
});
