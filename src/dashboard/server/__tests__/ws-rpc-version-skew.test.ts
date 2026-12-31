/**
 * PAN-4551: pages and servers of different versions meet on `/ws/rpc`, because a page stays open over an
 * update and also opens linked machines. The real route behind a real HTTP server; the client writes the
 * frames of a page with Effect 4.0.0-beta.73 by hand, whose request ids are strings.
 */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WS_METHODS } from '@overdeck/contracts';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { ReadModelService } from '../read-model.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { EventStoreService } from '../services/domain-services.js';
import { PanOpen } from '../services/open.js';
import { TerminalService } from '../services/terminal-service.js';
import { publishUiCommand, uiCommandSubscriberCount } from '../services/ui-commands.js';
import { websocketRpcRouteLayer } from '../ws-rpc.js';
import { _resetRpcHandlerMemoForTests } from '../ws-rpc-auth.js';
import { eventually } from '../../../../tests/helpers/eventually.js';

type Frame = Record<string, unknown> & { readonly _tag: string };

interface Page {
  readonly send: (frame: Frame) => void;
  /** The next frame of the server. */
  readonly next: () => Promise<Frame>;
}

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;
const sockets: WsClient[] = [];

// The methods under test need none of these.
const services = Layer.mergeAll(
  Layer.succeed(EventStoreService, {} as EventStoreService['Service']),
  Layer.succeed(ReadModelService, {} as ReadModelService['Service']),
  Layer.succeed(TerminalService, {} as TerminalService['Service']),
  Layer.succeed(PanOpen, {} as PanOpen['Service']),
);

async function bootServer(): Promise<number> {
  scope = await Effect.runPromise(Scope.make());
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(websocketRpcRouteLayer, { disableLogger: true }).pipe(Layer.provide(services), Layer.provideMerge(serverLayer));
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (!('port' in address)) throw new Error('expected a TCP address');
  return address.port;
}

async function openPage(): Promise<Page> {
  const { token } = await createAccessToken({ name: 'page', kind: 'token', scopes: ['admin'] });
  const ws = new WsClient(`ws://127.0.0.1:${port}/ws/rpc`, { headers: { authorization: `Bearer ${token}` } });
  sockets.push(ws);
  const received: Frame[] = [];
  const waiting: Array<(frame: Frame) => void> = [];
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data)) as Frame | Frame[];
    for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
      const waiter = waiting.shift();
      if (waiter) waiter(frame);
      else received.push(frame);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
  });
  return {
    send: (frame) => ws.send(JSON.stringify(frame)),
    next: () => new Promise((resolve) => {
      const frame = received.shift();
      if (frame) resolve(frame);
      else waiting.push(resolve);
    }),
  };
}

const request = (id: string | number, tag: string, payload: unknown = {}): Frame => ({ _tag: 'Request', id, tag, payload, headers: [] });
const openPlan = (path: string) => publishUiCommand({ id: path, type: 'open-xbrief', path });
const subscribers = (count: number) => eventually(() => expect(uiCommandSubscriberCount()).toBe(count));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4551-rpc-skew-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'rpc-skew-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  _resetRpcHandlerMemoForTests(); // each test has a server of its own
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

describe('/ws/rpc with a page on Effect 4.0.0-beta.73', () => {
  it('answers a call with the same string id', async () => {
    const page = await openPage();
    page.send(request('7', WS_METHODS.sendConversationMessage, { name: 'c', body: {} }));
    expect(await page.next()).toMatchObject({ _tag: 'Exit', requestId: '7', exit: { _tag: 'Success', value: { answered: false } } });
  });

  it('ends a stream with an exit for the same string id', async () => {
    const page = await openPage();
    page.send(request('8', WS_METHODS.deliverConversationMessage, { name: 'c', body: {} }));
    expect(await page.next()).toMatchObject({ _tag: 'Chunk', requestId: '8', values: [{ kind: 'refused' }] });
    page.send({ _tag: 'Ack', requestId: '8' });
    const exit = await page.next();
    expect(exit).toMatchObject({ _tag: 'Exit', requestId: '8', exit: { _tag: 'Success' } });
  });

  it('sends the next value after an ack, and stops the stream on the server at an interrupt', async () => {
    const page = await openPage();
    page.send(request('9', WS_METHODS.subscribeUiCommands));
    await subscribers(1);
    openPlan('/a.json');
    expect(await page.next()).toMatchObject({ _tag: 'Chunk', requestId: '9', values: [{ path: '/a.json' }] });
    page.send({ _tag: 'Ack', requestId: '9' });
    openPlan('/b.json');
    expect(await page.next()).toMatchObject({ _tag: 'Chunk', requestId: '9', values: [{ path: '/b.json' }] });

    page.send({ _tag: 'Interrupt', requestId: '9' });
    await subscribers(0);
  });

  it('answers a ping', async () => {
    const page = await openPage();
    page.send({ _tag: 'Ping' });
    expect(await page.next()).toEqual({ _tag: 'Pong' });
  });
});

describe('/ws/rpc with a page on Effect 4.2.2', () => {
  it('answers a call with a number id with the same number', async () => {
    const page = await openPage();
    page.send(request(7, WS_METHODS.sendConversationMessage, { name: 'c', body: {} }));
    expect(await page.next()).toMatchObject({ _tag: 'Exit', requestId: 7, exit: { _tag: 'Success' } });
  });

  it('fails only the request that names an unknown method, and the other stream goes on', async () => {
    const page = await openPage();
    page.send(request('1', WS_METHODS.subscribeUiCommands));
    await subscribers(1);
    page.send(request('2', 'aMethodOfANewerPage'));
    expect(await page.next()).toMatchObject({ _tag: 'Exit', requestId: '2', exit: { _tag: 'Failure' } });
    openPlan('/after.json');
    expect(await page.next()).toMatchObject({ _tag: 'Chunk', requestId: '1', values: [{ path: '/after.json' }] });
  });
});
