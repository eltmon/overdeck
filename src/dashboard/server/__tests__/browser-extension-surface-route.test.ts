/**
 * PAN-4551: `GET /ws/browser-extension` against a real Effect HTTP server and a real `ws` client, with the
 * extension surface faked: frames and acks, the messages of the pane, and the close codes.
 */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BROWSER_EXTENSION_SURFACE_CLOSE } from '@overdeck/contracts';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExtensionSurface, SurfaceSubscriber } from '../../../lib/browser/extensions/surfaces.js';

const surfaces = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../../lib/browser/extensions/surfaces.js', () => ({ findSurface: (id: string) => surfaces.get(id) ?? null }));

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { browserExtensionSurfaceRouteLayer } from '../routes/browser-extension-surface.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { eventually } from '../../../../tests/helpers/eventually.js';

function fakeSurface(kind: ExtensionSurface['kind']) {
  const subscribers = new Set<SurfaceSubscriber>();
  const calls: string[] = [];
  const surface = {
    surfaceId: 'surface-1',
    kind,
    tabId: 'tab-1',
    subscribe: (subscriber: SurfaceSubscriber) => {
      subscribers.add(subscriber);
      subscriber.size(320, 200);
      return () => void subscribers.delete(subscriber);
    },
    ackFrame: () => void calls.push('ack'),
    input: async (input: { readonly type: string }) => { calls.push(`input ${input.type}`); return true; },
    resize: async (width: number, height: number) => { calls.push(`resize ${width}x${height}`); return { width, height }; },
    close: async (reason: string) => void calls.push(`close ${reason}`),
  };
  surfaces.set(surface.surfaceId, surface);
  return { calls, subscribers, each: (run: (subscriber: SurfaceSubscriber) => void) => subscribers.forEach(run) };
}

interface Client {
  readonly ws: WsClient;
  readonly next: () => Promise<Buffer | string>;
  readonly closed: Promise<{ code: number; reason: string }>;
}

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;
const sockets: WsClient[] = [];

async function bootServer(): Promise<number> {
  scope = await Effect.runPromise(Scope.make());
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(browserExtensionSurfaceRouteLayer, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer));
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (!('port' in address)) throw new Error('expected a TCP address');
  return address.port;
}

async function connect(query = 'tabId=tab-1&surfaceId=surface-1'): Promise<Client> {
  const { token } = await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] });
  const ws = new WsClient(`ws://127.0.0.1:${port}/ws/browser-extension?${query}`, { headers: { authorization: `Bearer ${token}` } });
  sockets.push(ws);
  const messages: Array<Buffer | string> = [];
  const waiters: Array<(message: Buffer | string) => void> = [];
  ws.on('message', (data, isBinary) => {
    const message = isBinary ? (data as Buffer) : String(data);
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.once('close', (code, reason) => resolve({ code, reason: String(reason) })),
  );
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const next = () => new Promise<Buffer | string>((resolve) => {
    const message = messages.shift();
    if (message === undefined) waiters.push(resolve);
    else resolve(message);
  });
  return { ws, next, closed };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4551-extension-surface-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'extension-surface-internal-token';
  surfaces.clear();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  port = await bootServer();
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('GET /ws/browser-extension', () => {
  it('sends the size and then the frames in order, and passes each ack on', async () => {
    const surface = fakeSurface('popup');
    const client = await connect();
    expect(JSON.parse(String(await client.next()))).toEqual({ type: 'size', width: 320, height: 200 });

    surface.each((subscriber) => subscriber.frame(Buffer.from('A')));
    surface.each((subscriber) => subscriber.frame(Buffer.from('B')));
    expect(await client.next()).toEqual(Buffer.from('A'));
    expect(await client.next()).toEqual(Buffer.from('B'));

    client.ws.send(JSON.stringify({ type: 'ack' }));
    client.ws.send(JSON.stringify({ type: 'ack' }));
    await eventually(() => expect(surface.calls).toEqual(['ack', 'ack']));
  });

  it('applies the messages of the pane in order and drops what it does not know', async () => {
    const surface = fakeSurface('sidePanel');
    const client = await connect();
    client.ws.send('not json');
    client.ws.send(JSON.stringify({ type: 'text', text: 'hi' }));
    client.ws.send(JSON.stringify({ type: 'resize', width: 400, height: 600 }));
    client.ws.send(JSON.stringify({ type: 'close' }));
    await eventually(() => expect(surface.calls).toEqual(['input text', 'resize 400x600', 'close dismissed']));
  });

  it('says why the surface closed and then closes with 4404', async () => {
    const surface = fakeSurface('popup');
    const client = await connect();
    await client.next();
    surface.each((subscriber) => subscriber.closed('navigated'));
    expect(JSON.parse(String(await client.next()))).toEqual({ type: 'closed', reason: 'navigated' });
    expect(await client.closed).toEqual({ code: BROWSER_EXTENSION_SURFACE_CLOSE.gone, reason: 'navigated' });
  });

  it('closes at once with 4404 for an unknown surface and for a surface of another tab', async () => {
    fakeSurface('popup');
    const gone = { code: BROWSER_EXTENSION_SURFACE_CLOSE.gone, reason: 'surface gone' };
    expect(await (await connect('tabId=tab-1&surfaceId=unknown')).closed).toEqual(gone);
    expect(await (await connect('tabId=tab-2&surfaceId=surface-1')).closed).toEqual(gone);
  });

  it.each([
    { kind: 'popup' as const, calls: ['close socket_closed'] },
    { kind: 'sidePanel' as const, calls: [] },
  ])('ends the subscription when the client leaves a $kind', async ({ kind, calls }) => {
    const surface = fakeSurface(kind);
    const client = await connect();
    await client.next();
    expect(surface.subscribers.size).toBe(1);
    client.ws.close();
    await eventually(() => expect(surface.subscribers.size).toBe(0));
    expect(surface.calls).toEqual(calls);
  });
});
