/**
 * PAN-8188: over `/ws/rpc`, only the operator reads the conversation behind a chat with a managed bot. The real route
 * behind a real HTTP server. Its handler writes one line per subscription, so the line shows whether it was reached.
 */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WS_METHODS } from '@overdeck/contracts';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { ReadModelService } from '../read-model.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { EventStoreService } from '../services/domain-services.js';
import { PanOpen } from '../services/open.js';
import { TerminalService } from '../services/terminal-service.js';
import { websocketRpcRouteLayer } from '../ws-rpc.js';
import { _resetRpcHandlerMemoForTests } from '../ws-rpc-auth.js';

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

async function openPage(token: string): Promise<Page> {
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


beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-8188-rpc-bots-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'rpc-bots-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  _resetRpcHandlerMemoForTests();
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
  vi.restoreAllMocks();
  _resetRpcHandlerMemoForTests();
  await rm(home, { recursive: true, force: true });
});

describe('/ws/rpc and the conversations behind the chats of managed bots', () => {
  const BOT_SESSION = 'mbot-0123456789abcdef';

  /** Subscribes to a conversation and gives the first event, and whether the handler of conversations was reached. */
  async function subscribe(token: string, conversationName: string): Promise<{ event: unknown; reached: boolean }> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const page = await openPage(token);
    page.send({ _tag: 'Request', id: '1', tag: WS_METHODS.subscribeConversationMessages, payload: { conversationName }, headers: [] });
    const frame = await page.next();
    const reached = log.mock.calls.some(([line]) => String(line).includes(conversationName));
    log.mockRestore();
    return { event: (frame['values'] as unknown[] | undefined)?.[0], reached };
  }

  it('tells an access token no more than that the conversation is looked for', async () => {
    const reader = (await createAccessToken({ name: 'reader', kind: 'token', scopes: ['read:conversations'] })).token;
    const admin = (await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] })).token;
    for (const token of [reader, admin]) {
      expect(await subscribe(token, BOT_SESSION)).toEqual({ event: expect.objectContaining({ kind: 'discovering' }), reached: false });
    }
    expect((await subscribe(reader, '20270101-0001')).reached).toBe(true);
  });

  it('lets the operator through', async () => {
    expect((await subscribe('rpc-bots-internal-token', BOT_SESSION)).reached).toBe(true);
  });
});
