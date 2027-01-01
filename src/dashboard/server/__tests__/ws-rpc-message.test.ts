/**
 * PAN-7164: a message over `/ws/rpc` on a real socket. The session is judged at
 * every send, only the operator's own browser session may send, and the socket
 * and the POST route share one function, so one id is delivered once.
 */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { RpcSerialization, RpcServer } from 'effect/rpc';
import { PanRpcGroup, WS_METHODS } from '@overdeck/contracts';
import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deliver = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/overdeck/conversation-message.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  handleConversationMessage: deliver,
}));
vi.mock('../../../lib/overdeck/conversation-diffs.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  lookupConversation: (key: string) => (key === '7' ? { name: 'by-id' } : null),
}));

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { newestActivityMs } from '../../../lib/overdeck/long-absence.js';
import { jsonResponse } from '../http-helpers.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { sendConversationMessageAs } from '../services/conversation-message-door.js';
import { RECEIPTS_BOOT_ID } from '../services/conversation-message-receipts.js';
import { authorizeRpcUpgrade } from '../ws-rpc-auth.js';
import { messageRpcHandlers } from '../ws-rpc-message.js';
import { eventually } from '../../../../tests/helpers/eventually.js';

const ORIGIN = 'http://localhost:3011';
const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;
const sockets: WsClient[] = [];

async function boot(): Promise<number> {
  const group = PanRpcGroup.omit(...[...PanRpcGroup.requests.keys()].filter((tag) => tag !== WS_METHODS.deliverConversationMessage && tag !== WS_METHODS.sendConversationMessage) as never[]);
  const routes = Layer.unwrap(Effect.gen(function* () {
    const context = yield* Layer.build(Layer.mergeAll(group.toLayer(messageRpcHandlers as never), RpcSerialization.layerJson));
    const rpcHttp = yield* RpcServer.toHttpEffectWebsocket(group).pipe(Effect.provide(context as never));
    return HttpRouter.add('GET', '/ws/rpc', Effect.gen(function* () {
      const auth = authorizeRpcUpgrade(yield* HttpServerRequest.HttpServerRequest);
      return auth.ok ? yield* rpcHttp : jsonResponse({ error: auth.message }, { status: auth.status });
    }));
  }) as never) as Layer.Layer<never, never, HttpRouter.HttpRouter>;
  scope = await Effect.runPromise(Scope.make());
  const server = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(routes, { disableLogger: true }).pipe(Layer.provideMerge(server));
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const { address } = Context.get(context, HttpServer.HttpServer);
  if (!('port' in address)) throw new Error('expected a TCP address');
  return address.port;
}

const sessionCookie = () => dashboardSessionCookieHeader().split(';')[0]!;

function connect(headers: Record<string, string>): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/rpc`, { headers });
    sockets.push(ws);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

let nextId = 0;
interface Sent { received: Promise<void>; answer: Promise<unknown> }
/** One request on the raw socket. Like the page's client, it confirms every chunk. */
function begin(ws: WsClient, body: Record<string, unknown>, name = 'conv-a', headers: Array<[string, string]> = []): Sent {
  const id = String(++nextId);
  let gotReceived!: () => void;
  const received = new Promise<void>((resolve) => { gotReceived = resolve; });
  const answer = new Promise((resolve) => {
    let last: unknown;
    const read = (raw: unknown) => {
      for (const message of [JSON.parse(String(raw))].flat() as Array<{ _tag: string; requestId?: string; values?: Array<{ kind: string }> }>) {
        if (message.requestId !== id) continue;
        if (message._tag === 'Chunk') {
          for (const update of message.values!) {
            if (update.kind === 'received') gotReceived();
            last = update;
          }
          ws.send(JSON.stringify({ _tag: 'Ack', requestId: id }));
        } else if (message._tag === 'Exit') {
          ws.off('message', read);
          resolve(last);
        }
      }
    };
    ws.on('message', read);
    ws.send(JSON.stringify({ _tag: 'Request', id, tag: WS_METHODS.deliverConversationMessage, payload: { name, body }, headers }));
  });
  return { received, answer };
}
const send = (...args: Parameters<typeof begin>): Promise<unknown> => begin(...args).answer;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-7164-rpc-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'message-internal-token';
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'first-session';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  deliver.mockReset().mockImplementation(async () => jsonResponse({ ok: true }));
  port = await boot();
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await _settleAccessTokenWritesForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
  _resetAccessTokensForTests();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME; else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('pan.deliverConversationMessage', () => {
  it('delivers as the operator and gives the answer of the route', async () => {
    deliver.mockImplementation(async () => jsonResponse({ error: 'No session' }, { status: 409 }));
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    await expect(send(ws, { message: 'hi', clientMessageId: 'm1' }, '7')).resolves.toEqual({
      kind: 'answered', status: 409, body: '{"error":"No session"}', boot: RECEIPTS_BOOT_ID,
    });
    const [name, body, deps] = deliver.mock.calls[0]!;
    expect([name, body]).toEqual(['by-id', { message: 'hi', clientMessageId: 'm1' }]);
    expect(deps.authorizeComposerCommand).toBeTypeOf('function');

    await sendConversationMessageAs({ kind: 'root-session' }, '7', { message: 'by post', clientMessageId: 'm2' });
    expect(deliver.mock.calls[1]![2].sender).toEqual(deps.sender);
  });

  it('ends the offer of the simple view with a message that was taken, not with one that was refused (PAN-8326)', async () => {
    const person = { kind: 'root-session' } as const;
    deliver.mockImplementationOnce(async () => jsonResponse({ error: 'No session' }, { status: 409 }));
    await sendConversationMessageAs(person, '7', { message: 'refused', clientMessageId: 'offer-1' });
    const before = newestActivityMs();
    const sentAt = Date.now();
    await sendConversationMessageAs(person, '7', { message: 'taken', clientMessageId: 'offer-2' });
    expect(before).toBeNull();
    expect(newestActivityMs()).toBeGreaterThanOrEqual(sentAt);
  });

  it('says at once that it has the message, long before the delivery is settled (PAN-7275)', async () => {
    let finish!: () => void;
    deliver.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(jsonResponse({ ok: true })); }));
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    const { received, answer } = begin(ws, { message: 'slow', clientMessageId: 'slow' });
    await received;
    let settled = false;
    void answer.then(() => { settled = true; });
    // A later request on the same socket is answered first, so the open delivery holds nothing up.
    await expect(send(ws, { message: 'linked', clientMessageId: 'l2' }, '@studio/conv-a')).resolves.toMatchObject({ kind: 'refused' });
    expect(settled).toBe(false);
    finish();
    await expect(answer).resolves.toMatchObject({ kind: 'answered', status: 200, body: '{"ok":true}' });
  });

  it('sends a page from before the update to the route, and leaves its other streams alone (PAN-7275)', async () => {
    let finish!: () => void;
    deliver.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(jsonResponse({ ok: true })); }));
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    const { received, answer } = begin(ws, { message: 'open stream', clientMessageId: 'open' });
    await received;
    const old = new Promise((resolve) => {
      ws.on('message', (raw) => {
        const exit = ([JSON.parse(String(raw))].flat() as Array<{ _tag: string; requestId?: string; exit?: { value?: unknown } }>)
          .find((message) => message._tag === 'Exit' && message.requestId === '9000');
        if (exit) resolve(exit.exit?.value);
      });
    });
    ws.send(JSON.stringify({ _tag: 'Request', id: '9000', tag: 'pan.sendConversationMessage', payload: { name: 'conv-a', body: { message: 'old' } }, headers: [] }));
    await expect(old).resolves.toMatchObject({ answered: false, status: 0, body: '' });
    expect(deliver).toHaveBeenCalledTimes(1);
    finish();
    await expect(answer).resolves.toMatchObject({ kind: 'answered', status: 200 });
  });

  it('goes on with the delivery when the page goes away after it was received (PAN-7275)', async () => {
    let finish!: () => void;
    const delivered = vi.fn();
    deliver.mockImplementation(() => new Promise((resolve) => { finish = () => { delivered(); resolve(jsonResponse({ ok: true })); }; }));
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    const body = { message: 'left', clientMessageId: 'left' };
    await begin(ws, body).received;
    ws.terminate();
    finish();
    const again = await sendConversationMessageAs({ kind: 'root-session' }, 'conv-a', { ...body, retry: true, sentToBoot: RECEIPTS_BOOT_ID });
    expect(again.status).toBe(200);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('delivers one id once, whichever way asks second', async () => {
    let finish!: () => void;
    deliver.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(jsonResponse({ ok: true })); }));
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    const body = { message: 'once', clientMessageId: 'same' };
    const bySocket = send(ws, body);
    await eventually(() => expect(deliver).toHaveBeenCalledTimes(1));
    const byPost = sendConversationMessageAs({ kind: 'root-session' }, 'conv-a', body);
    finish();
    await expect(bySocket).resolves.toMatchObject({ kind: 'answered', status: 200 });
    expect((await byPost).status).toBe(200);
    expect((await sendConversationMessageAs({ kind: 'root-session' }, 'conv-a', { ...body, retry: true })).status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('leaves a linked machine\'s conversation to the route, which forwards it', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    await expect(send(ws, { message: 'hi', clientMessageId: 'l' }, '@studio/conv-a')).resolves.toMatchObject({ kind: 'refused' });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('answers a retry from the receipt of the message that did arrive', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    const body = { message: 'hi', clientMessageId: 'arrived' };
    const first = await send(ws, body) as { body: string };
    const again = await sendConversationMessageAs({ kind: 'root-session' }, 'conv-a', { ...body, retry: true, sentToBoot: RECEIPTS_BOOT_ID });
    expect(again.status).toBe(200);
    expect(await HttpServerResponse.toWeb(again).text()).toBe(first.body);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('delivers a retry with no receipt only when it says which process it was sent to', async () => {
    const send_ = (sentToBoot?: string) => sendConversationMessageAs({ kind: 'root-session' }, 'conv-a', {
      message: 'lost', clientMessageId: `retry-${sentToBoot}`, retry: true, sentToBoot,
    });
    expect((await send_()).status).toBe(409);
    expect(deliver).not.toHaveBeenCalled();
    expect((await send_(RECEIPTS_BOOT_ID)).status).toBe(200);
    expect((await send_(RECEIPTS_BOOT_ID)).status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('keeps the socket and answers when the delivery breaks', async () => {
    deliver.mockRejectedValue(new Error('boom'));
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    await expect(send(ws, { message: 'hi', clientMessageId: 'x' })).resolves.toMatchObject({ kind: 'answered', status: 500 });
    expect(ws.readyState).toBe(WsClient.OPEN);
  });

  it('sends nothing once the session has ended, though the socket is still open', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: sessionCookie() });
    await expect(send(ws, { message: 'before', clientMessageId: 'b' })).resolves.toMatchObject({ kind: 'answered' });

    process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'second-session';
    _resetDashboardSessionTokenForTests();
    await expect(send(ws, { message: 'after', clientMessageId: 'a' })).resolves.toMatchObject({ kind: 'refused', status: 0, body: '' });
    expect(ws.readyState).toBe(WsClient.OPEN);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('refuses every other credential, also one with every scope', async () => {
    const admin = await createAccessToken({ name: 'ci', kind: 'token', scopes: ['admin'] });
    for (const headers of [{ authorization: `Bearer ${admin.token}` }, { authorization: 'Bearer message-internal-token' }]) {
      const ws = await connect({ origin: ORIGIN, ...headers });
      await expect(send(ws, { message: 'no', clientMessageId: 'n' })).resolves.toMatchObject({ kind: 'refused' });
      // Nor does a guessed session inside the message: it needs the secret of the cookie.
      await expect(send(ws, { message: 'no', clientMessageId: 'n' }, 'conv-a', [['cookie', 'overdeck_session=guess']])).resolves.toMatchObject({ kind: 'refused' });
    }
    expect(deliver).not.toHaveBeenCalled();
  });
});
