/**
 * PAN-7249: a client that drops its connection never ends the dashboard process.
 *
 * The real raw handlers and Effect's real Node server run on a random port, and clients reset their
 * TCP connection (`resetAndDestroy()`) at every stage of a request and an upgrade. An `error` event
 * without a listener reaches `uncaughtException`, which is what ended the live server, so each test
 * asserts that nothing arrived there.
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import { Effect, Exit, Scope } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { atPath, onUpgrade } from '../upgrade-dispatcher.js';

const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_DISABLE_DEACON', 'OVERDECK_ANYWHERE_SUPERVISOR'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const uncaught: Error[] = [];
const onUncaught = (error: Error): void => { uncaught.push(error); };
let vitestListeners: NodeJS.UncaughtExceptionListener[] = [];
let home: string;
let server: Server;
let scope: Scope.Closeable;
let port: number;
const open = new Set<Socket>();
/** Resolved when a handler runs a route, so a test can reset a connection while the route is working. */
let routeEntered: (() => void) | null = null;
let releaseRoute: (() => void) | null = null;

/** Stand-ins for the Effect routes: a refused `/ws/rpc`, the static fallback and a large answer. */
const app = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.url.startsWith('/api/large')) return HttpServerResponse.text('x'.repeat(8 * 1024 * 1024));
  if (routeEntered) {
    routeEntered();
    yield* Effect.promise(() => new Promise<void>((resolve) => { releaseRoute = resolve; }));
  }
  if (request.url.startsWith('/ws/rpc')) return HttpServerResponse.text('Unauthorized', { status: 401 });
  return HttpServerResponse.text('<html></html>');
});

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  home = await mkdtemp(join(tmpdir(), 'pan-7249-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'pan-7249-token';
  delete process.env.OVERDECK_DISABLE_DEACON;
  delete process.env.OVERDECK_ANYWHERE_SUPERVISOR;
  const { installRawNodeHandlers } = await import('../server.js');
  scope = Effect.runSync(Scope.make());
  await Effect.runPromise(Effect.gen(function* () {
    const http = yield* NodeHttpServer.make(() => {
      server = createServer();
      installRawNodeHandlers(server);
      return server;
    }, { host: '127.0.0.1', port: 0, gracefulShutdownTimeout: 0 });
    yield* http.serve(app);
  }).pipe(Effect.provideService(Scope.Scope, scope)) as Effect.Effect<void>);
  port = (server.address() as AddressInfo).port;
  vitestListeners = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', onUncaught);
}, 120_000);

afterEach(() => {
  uncaught.length = 0;
  routeEntered = null;
  releaseRoute?.();
  releaseRoute = null;
});

afterAll(async () => {
  for (const socket of open) socket.destroy();
  server.closeAllConnections();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  process.off('uncaughtException', onUncaught);
  for (const listener of vitestListeners) process.on('uncaughtException', listener);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(home, { recursive: true, force: true });
});

const upgrade = (path: string, headers: Record<string, string> = {}): string => [
  `GET ${path} HTTP/1.1`,
  ...Object.entries({ Host: `127.0.0.1:${port}`, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers }).map(([name, value]) => `${name}: ${value}`),
  '', '',
].join('\r\n');

/** A connected client and the server's side of the same connection. */
async function dial(): Promise<{ client: Socket; closed: Promise<void>; serverSide: Socket }> {
  const accepted = new Promise<Socket>((resolve) => server.once('connection', resolve));
  const client = connect(port, '127.0.0.1');
  open.add(client);
  client.on('error', () => undefined);
  client.once('close', () => open.delete(client));
  const serverSide = await accepted;
  const closed = new Promise<void>((resolve) => serverSide.once('close', () => resolve()));
  return { client, closed, serverSide };
}

async function assertAlive(): Promise<void> {
  // An error event that nobody handles is raised before 'close'; one turn lets the last one arrive.
  await new Promise((resolve) => setImmediate(resolve));
  expect(uncaught.map((error) => error.stack)).toEqual([]);
  expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
}

const REFUSED = [
  ['/ws/rpc', {}],
  ['/?token=x', {}],
  ['/ws/nobody', {}],
  ['/ws/terminal?session=x', {}],
  ['/ws/terminal?session=x', { Origin: 'https://evil.example' }],
  ['/ws/voice', {}],
  ['/ws/autopreso', {}],
  ['/ws/forward?port=5173', {}],
  ['/ws/browser-tunnel', {}],
  ['/ws/browser-device-tunnel', {}],
  ['/ws/browser-desktop-tunnel', {}],
  ['/ws/browser-bridge', {}],
  ['/ws/linked/env/rpc', {}],
  ['/ws/link', {}],
] as const satisfies ReadonlyArray<readonly [string, Record<string, string>]>;
const ROUNDS = 5;

describe('a dropped connection (PAN-7249)', () => {
  it.each(['/ws/rpc', '/?token=x', '/ws/nobody'])('survives a reset while the route for an upgrade of %s is working', async (path) => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const entered = new Promise<void>((resolve) => { routeEntered = resolve; });
      const { client, closed, serverSide } = await dial();
      client.write(upgrade(path));
      await entered;
      expect(serverSide.listenerCount('error')).toBeGreaterThan(0);
      client.resetAndDestroy();
      await closed;
      releaseRoute?.();
    }
    routeEntered = null;
    await assertAlive();
  });

  it.each(REFUSED)('survives a reset right after an upgrade of %s %j', async (path, headers) => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const { client, closed } = await dial();
      client.write(upgrade(path, headers), () => client.resetAndDestroy());
      await closed;
    }
    await assertAlive();
  });

  it('survives a reset before the first byte, in a half-sent request, and in a secure-channel handshake', async () => {
    const half = upgrade('/ws/rpc').slice(0, 40);
    for (const bytes of [null, half, Buffer.from([0]), Buffer.from('\0ovd')]) {
      const { client, closed, serverSide } = await dial();
      expect(serverSide.listenerCount('error')).toBeGreaterThan(0);
      if (bytes === null) client.resetAndDestroy();
      else {
        client.write(bytes);
        await new Promise<void>((resolve) => serverSide.once('data', () => resolve()));
        client.resetAndDestroy();
      }
      await closed;
    }
    await assertAlive();
  });

  it('survives a reset in the middle of an ordinary answer', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const { client, closed } = await dial();
      client.write(`GET /api/large HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      await new Promise<void>((resolve) => client.once('data', () => resolve()));
      client.resetAndDestroy();
      await closed;
    }
    await assertAlive();
  });

  it('answers 500 to an upgrade whose handler throws, and stays up', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { client, closed } = await dial();
    const answer = new Promise<string>((resolve) => client.once('data', (chunk) => resolve(chunk.toString())));
    onUpgrade(server, { name: 'throws', takes: atPath('/ws/throws'), handle: () => { throw new Error('handler bug'); } });
    client.write(upgrade('/ws/throws'));
    expect(await answer).toMatch(/^HTTP\/1\.1 500 /);
    await closed;
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('[connection-guard]'), expect.any(Error));
    logged.mockRestore();
    await assertAlive();
  });

  it.each(['/ws/rpc', '/ws/terminal?session=x', '/ws/nobody', '//'])('answers an upgrade of %s with a malformed Host header', async (path) => {
    const { client, closed } = await dial();
    const answer = new Promise<string>((resolve) => client.once('data', (chunk) => resolve(chunk.toString())));
    client.write(upgrade(path, { Host: 'not a host' }));
    expect(await answer).toMatch(/^HTTP\/1\.1 \d{3} /);
    client.end();
    await closed;
    await assertAlive();
  });

  it('survives a malformed WebSocket frame on /ws/link', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const { client, closed } = await dial();
      client.once('data', () => {
        client.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
        client.resume();
      });
      client.write(upgrade('/ws/link'));
      await closed;
    }
    await assertAlive();
  });

  it('survives a malformed WebSocket frame before the tunnel has its own listeners', async () => {
    const { setupBrowserDesktopTunnelWebSocket } = await import('../ws-browser-desktop-tunnel.js');
    const tunnel = createServer();
    setupBrowserDesktopTunnelWebSocket(tunnel, {
      channelOf: () => null,
      authorize: () => ({ ok: true, credential: { kind: 'root-session' } }) as never,
      decision: () => Promise.resolve({ allowed: true, locked: false, reason: null }),
    });
    await new Promise<void>((resolve) => tunnel.listen(0, '127.0.0.1', resolve));
    const client = connect((tunnel.address() as AddressInfo).port, '127.0.0.1');
    client.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    const answer = new Promise<string>((resolve) => client.once('data', (chunk) => resolve(chunk.toString())));
    client.write(upgrade('/ws/browser-desktop-tunnel'));
    expect(await answer).toMatch(/^HTTP\/1\.1 101 /);
    client.write(Buffer.from([0xff, 0xff, 0xff, 0xff])); // reserved bits and an unknown opcode
    client.resume();
    await closed;
    tunnel.close();
    await assertAlive();
  });
});
