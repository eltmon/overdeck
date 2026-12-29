/**
 * PAN-6038 (WI-12): `GET /ws/browser` against a real Effect HTTP server and a real `ws` client,
 * with the browser host faked. Proves CP-A on Effect beta.73: binary writes arrive as binary,
 * a `Socket.CloseEvent` closes with its code, and the frame window paces frames by client acks.
 */
import { createServer } from 'node:http';
import type { Socket as NetSocket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput, BrowserTabEvent, BrowserTabSnapshot } from '@overdeck/contracts';
import { Context, Effect, Exit, Layer, Queue, Scope, Stream } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _resetAccessTokensForTests,
  _settleAccessTokenWritesForTests,
  createAccessToken,
  revokeAccessToken,
} from '../../../lib/access-tokens.js';
import type { ViewerOutput } from '../../../lib/browser/host-types.js';
import { BrowserTabNotFoundError, BrowserTabNotLiveError, BrowserUnavailableError, ServerBrowser } from '../../../lib/browser/server-browser.js';
import type { BrowserViewer } from '../../../lib/browser/viewer.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';
import { browserStreamRouteLayer } from '../routes/browser-stream.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { registerRevocationClosers } from '../ws-rpc-auth.js';

type Attach = ServerBrowser['Service']['attachViewer'];

/** The fake host's behavior for the next attach. */
let attachBehavior: 'viewer' | 'gone' | 'unavailable' | 'crashed' = 'viewer';
let hostEvents: Queue.Queue<BrowserTabEvent>;

const CRASHED: BrowserTabSnapshot = {
  tabId: 'tab-1',
  owner: { kind: 'floating' },
  profileId: 'default',
  navStatus: { _tag: 'LoadFailed', url: 'https://a.test/', title: '', code: -1, description: 'Page crashed' },
  lifecycle: { _tag: 'Crashed', url: 'https://a.test/', crashCount: 3 },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: null,
  executionHost: { kind: 'local' },
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:01.000Z',
};
let output: Queue.Queue<ViewerOutput>;
let inputs: BrowserStreamInput[];
let attachedWith: Parameters<Attach>[0] | null;

const fakeAttach: Attach = (input) =>
  Effect.gen(function* () {
    attachedWith = input;
    if (attachBehavior === 'gone') return yield* Effect.fail(new BrowserTabNotFoundError({ tabId: input.tabId }));
    if (attachBehavior === 'crashed') return yield* Effect.fail(new BrowserTabNotLiveError({ snapshot: CRASHED }));
    if (attachBehavior === 'unavailable') {
      return yield* Effect.fail(
        new BrowserUnavailableError({
          reason: 'engine_not_installed',
          detail: 'Chromium is not installed.',
          fixCommand: 'pan browser setup',
        }),
      );
    }
    const viewer: BrowserViewer = {
      output,
      input: (message) => Effect.sync(() => void inputs.push(message)),
    };
    return viewer;
  });

const fakeBrowser = {
  attachViewer: fakeAttach,
  get events() {
    return Stream.fromQueue(hostEvents);
  },
} as unknown as ServerBrowser['Service'];

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;
let unregisterClosers: () => void;
const sockets: WsClient[] = [];
/** The server's end of each connection, newest last. */
let connections: NetSocket[] = [];

async function bootServer(): Promise<number> {
  scope = await Effect.runPromise(Scope.make());
  connections = [];
  const server = createServer().on('connection', (connection) => connections.push(connection));
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => server, { host: '127.0.0.1', port: 0 });
  // Route handlers read services from the request context, as the dashboard provides them.
  const app = HttpRouter.serve(browserStreamRouteLayer, { disableLogger: true }).pipe(
    Layer.provide(Layer.succeed(ServerBrowser, fakeBrowser)),
    Layer.provideMerge(serverLayer),
  );
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  return address.port;
}

const adminToken = async () => (await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] })).token;

/** Every message the client receives, in order, with binary as ArrayBuffer. */
interface Client {
  readonly ws: WsClient;
  readonly messages: Array<ArrayBuffer | string>;
  readonly next: () => Promise<ArrayBuffer | string>;
  readonly closed: Promise<{ code: number; reason: string }>;
}

function connect(token: string | null, query = 'tabId=tab-1'): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/browser?${query}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    ws.binaryType = 'arraybuffer';
    sockets.push(ws);
    const messages: Array<ArrayBuffer | string> = [];
    const waiters: Array<(message: ArrayBuffer | string) => void> = [];
    let read = 0;
    ws.on('message', (data, isBinary) => {
      const message = isBinary ? (data as ArrayBuffer) : String(data);
      messages.push(message);
      const waiter = waiters.shift();
      if (waiter) {
        read += 1;
        waiter(message);
      }
    });
    const closed = new Promise<{ code: number; reason: string }>((done) =>
      ws.once('close', (code, reason) => done({ code, reason: String(reason) })),
    );
    const next = () =>
      new Promise<ArrayBuffer | string>((done) => {
        if (read < messages.length) done(messages[read++]!);
        else waiters.push(done);
      });
    ws.once('open', () => resolve({ ws, messages, next, closed }));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
  });
}

const offer = (item: ViewerOutput) => Effect.runSync(Queue.offer(output, item));
const frame = (text: string, acks: string[]): ViewerOutput => ({
  type: 'frame',
  data: new TextEncoder().encode(text),
  ack: Effect.sync(() => void acks.push(text)),
});
/** The next binary message, skipping text (the probe ack's `stats`). */
const nextBinary = async (client: Client): Promise<ArrayBuffer> => {
  for (;;) {
    const message = await client.next();
    if (typeof message !== 'string') return message;
  }
};
const binaries = (client: Client) => client.messages.filter((message) => typeof message !== 'string');
const ack = (client: Client) => client.ws.send(JSON.stringify({ type: 'ack' }));
const text = (message: ArrayBuffer | string) => (typeof message === 'string' ? message : new TextDecoder().decode(message));
const quiet = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6038-browser-stream-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'browser-stream-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  unregisterClosers = registerRevocationClosers();
  attachBehavior = 'viewer';
  output = Effect.runSync(Queue.unbounded<ViewerOutput>());
  hostEvents = Effect.runSync(Queue.unbounded<BrowserTabEvent>());
  inputs = [];
  attachedWith = null;
  port = await bootServer();
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  unregisterClosers();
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

describe('GET /ws/browser auth and errors', () => {
  it('refuses an upgrade with no credential (401) and a non-admin token (403)', async () => {
    await expect(connect(null)).rejects.toThrow('upgrade refused: 401');
    const { token } = await createAccessToken({ name: 'operate', kind: 'token', scopes: ['operate'] });
    await expect(connect(token)).rejects.toThrow('upgrade refused: 403');
  });

  it('answers 400 without a tabId and 404 to a plain GET', async () => {
    const token = await adminToken();
    await expect(connect(token, 'maxWidth=100')).rejects.toThrow('upgrade refused: 400');
    const plain = await fetch(`http://127.0.0.1:${port}/ws/browser?tabId=tab-1`, { headers: { authorization: `Bearer ${token}` } });
    expect(plain.status).toBe(404);
  });

  it('closes with 4404 for an unknown tab', async () => {
    attachBehavior = 'gone';
    const client = await connect(await adminToken());
    expect(await client.closed).toMatchObject({ code: 4404 });
  });

  it('sends unavailable and then closes with 4503 when the engine cannot run', async () => {
    attachBehavior = 'unavailable';
    const client = await connect(await adminToken());
    const closed = await client.closed;
    expect(closed.code).toBe(4503);
    expect(Buffer.byteLength(closed.reason)).toBeLessThanOrEqual(123);
    expect(JSON.parse(text(client.messages[0]!))).toEqual({
      type: 'unavailable',
      reason: 'engine_not_installed',
      message: 'Chromium is not installed.',
      fixCommand: 'pan browser setup',
    });
  });

  it('shows a crashed tab without relaunching it, and reconnects once it loads again', async () => {
    attachBehavior = 'crashed';
    const client = await connect(await adminToken());
    expect(JSON.parse(text(await client.next()))).toEqual({ type: 'tab', snapshot: CRASHED });
    // PAN-6039 D-3: the strip's owner tabs follow (a group-less floating tab is alone).
    expect(JSON.parse(text(await client.next()))).toEqual({ type: 'tabs', tabs: [CRASHED] });
    await quiet();
    expect(client.ws.readyState).toBe(WsClient.OPEN);
    Effect.runSync(
      Queue.offer(hostEvents, { type: 'lifecycle', tabId: 'tab-1', lifecycle: { _tag: 'Live' }, createdAt: 'x', serverEpoch: 'e', revision: 2 }),
    );
    expect(await client.closed).toMatchObject({ code: 1012 });
  });

  it('closes with 4404 when a crashed tab is closed', async () => {
    attachBehavior = 'crashed';
    const client = await connect(await adminToken());
    await client.next();
    Effect.runSync(Queue.offer(hostEvents, { type: 'closed', tabId: 'tab-1', createdAt: 'x', serverEpoch: 'e', revision: 2 }));
    expect(await client.closed).toMatchObject({ code: 4404 });
  });

  it('closes an open stream with 4401 when its credential is revoked', async () => {
    const { token, record } = await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] });
    const client = await connect(token);
    await revokeAccessToken(record.id);
    expect(await client.closed).toMatchObject({ code: 4401 });
  });
});

describe('GET /ws/browser streaming', () => {
  it('passes the size and quality query to attachViewer, clamped', async () => {
    await connect(await adminToken(), 'tabId=tab-9&maxWidth=1920&maxHeight=99999&quality=55');
    // PAN-6046 (D-8): an access token is not a person's session.
    expect(attachedWith).toEqual({ tabId: 'tab-9', canOperate: true, maxWidth: 1920, maxHeight: 4320, quality: 55, person: false, frames: true });
  });

  it('PAN-6050: frames=0 asks for an outputs-only viewer', async () => {
    await connect(await adminToken(), 'tabId=tab-9&frames=0');
    expect(attachedWith).toMatchObject({ tabId: 'tab-9', frames: false });
  });

  it('sends frames as binary behind a 0-byte probe and releases the next frame only on acks', async () => {
    const client = await connect(await adminToken());
    const chromiumAcks: string[] = [];
    offer(frame('A', chromiumAcks));
    offer(frame('B', chromiumAcks));
    const probe = await client.next();
    expect(probe).toBeInstanceOf(ArrayBuffer);
    expect((probe as ArrayBuffer).byteLength).toBe(0);
    const first = await client.next();
    expect(first).toBeInstanceOf(ArrayBuffer);
    expect(text(first)).toBe('A');
    await quiet();
    expect(binaries(client)).toHaveLength(2);
    expect(chromiumAcks).toEqual([]);
    ack(client); // the probe
    await quiet();
    expect(binaries(client)).toHaveLength(2);
    ack(client); // frame A: Chromium is released and B goes out
    expect((await nextBinary(client)).byteLength).toBe(0);
    expect(text(await nextBinary(client))).toBe('B');
    expect(chromiumAcks).toEqual(['A']);
  });

  it('keeps only the newest waiting frame and still acks the one it replaced', async () => {
    const client = await connect(await adminToken());
    const chromiumAcks: string[] = [];
    offer(frame('A', chromiumAcks));
    await client.next();
    await client.next();
    offer(frame('B', chromiumAcks));
    offer(frame('C', chromiumAcks));
    await quiet();
    expect(chromiumAcks).toEqual(['B']);
    ack(client);
    ack(client);
    await nextBinary(client);
    expect(text(await nextBinary(client))).toBe('C');
  });

  it('writes JSON outputs as text messages', async () => {
    const client = await connect(await adminToken());
    offer({ type: 'viewport', width: 1280, height: 800 });
    expect(JSON.parse(text(await client.next()))).toEqual({ type: 'viewport', width: 1280, height: 800 });
  });

  it('drops malformed and unknown input without closing, and passes valid input on', async () => {
    const client = await connect(await adminToken());
    client.ws.send('not json');
    // `probe` became a real input in P15 (PAN-6051); an unknown type stands in.
    client.ws.send(JSON.stringify({ type: 'teleport', x: 1, y: 1 }));
    client.ws.send(JSON.stringify({ type: 'text', text: '' }));
    client.ws.send(JSON.stringify({ type: 'takeControl' }));
    await quiet();
    expect(client.ws.readyState).toBe(WsClient.OPEN);
    expect(inputs).toEqual([{ type: 'takeControl' }]);
  });

  it('closes with 4404 on gone and 1012 on reconnect', async () => {
    const gone = await connect(await adminToken());
    offer({ type: 'gone' });
    expect(await gone.closed).toMatchObject({ code: 4404 });
    output = Effect.runSync(Queue.unbounded<ViewerOutput>());
    const replaced = await connect(await adminToken());
    offer({ type: 'reconnect' });
    expect(await replaced.closed).toMatchObject({ code: 1012 });
  });

  /** A `tab` output of about 1 MiB; text outputs do not wait for acks. */
  const bigOutput = (): ViewerOutput => ({
    type: 'tab',
    snapshot: { ...CRASHED, navStatus: { _tag: 'LoadFailed', url: 'https://a.test/', title: 'x'.repeat(1024 * 1024), code: -1, description: '' } },
  });

  it('disconnects a viewer that stops reading', async () => {
    const client = await connect(await adminToken());
    const connection = connections.at(-1)!;
    const closed = new Promise<void>((resolve) => connection.once('close', () => resolve()));
    client.ws.pause();
    // More than the 8 MiB limit and what the two kernel buffers can hold.
    for (let sent = 0; sent < 32; sent += 1) offer(bigOutput());
    await closed;
    expect(connection.destroyed).toBe(true);
  });

  it('keeps a viewer that reads, however much it gets', async () => {
    const client = await connect(await adminToken());
    for (let sent = 0; sent < 12; sent += 1) {
      offer(bigOutput());
      expect(text(await client.next())).toHaveLength(JSON.stringify(bigOutput()).length);
    }
    expect(client.ws.readyState).toBe(WsClient.OPEN);
  });

  it('reports the probe round trip as stats', async () => {
    const client = await connect(await adminToken());
    offer(frame('A', []));
    await client.next();
    await client.next();
    ack(client);
    const stats = JSON.parse(text(await client.next()));
    expect(stats.type).toBe('stats');
    expect(Number.isInteger(stats.latencyMs)).toBe(true);
  });
});
