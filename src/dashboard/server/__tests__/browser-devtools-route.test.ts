/**
 * PAN-6049 (WI-6): the docked DevTools routes against a real Effect HTTP server and a real `ws`
 * client, with the browser host faked. The relay is the real `openDevToolsRelay` over a fake
 * Playwright page whose in-process session is faked, and the frontend reads a fake reader page.
 */
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserTabEvent, BrowserTabSnapshot } from '@overdeck/contracts';
import { Context, Effect, Exit, Layer, Option, Queue, Scope, Stream } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest } from 'effect/unstable/http';
import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetAccessTokensForTests,
  _settleAccessTokenWritesForTests,
  createAccessToken,
} from '../../../lib/access-tokens.js';
import { DEVTOOLS_STORAGE_SHIM } from '../../../lib/browser/devtools-frontend.js';
import type { ServerTab } from '../../../lib/browser/host-types.js';
import { BrowserTabNotFoundError, ServerBrowser } from '../../../lib/browser/server-browser.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { browserDevToolsRouteLayer } from '../routes/browser-devtools.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { remoteGateRejection } from '../remote-request-gate.js';
import { registerRevocationClosers } from '../ws-rpc-auth.js';

const REV = '971a7443abcdef';

const snapshot = (tabId: string, lifecycle: BrowserTabSnapshot['lifecycle']): BrowserTabSnapshot => ({
  tabId,
  owner: { kind: 'floating' },
  profileId: 'default',
  navStatus: { _tag: 'Idle' } as BrowserTabSnapshot['navStatus'],
  lifecycle,
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: null,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
});

/** A Playwright page whose in-process page session answers every command with `{ ok: method }`. */
function fakePage(options: { readonly supported?: boolean } = {}) {
  const raw = {
    _sessionId: 'page-sid',
    send: vi.fn(async (method: string) => ({ ok: method })),
    createChildSession: vi.fn(),
    dispose: vi.fn(),
  };
  const impl = Object.assign(new EventEmitter(), { _session: raw });
  const client = { detach: vi.fn(async () => undefined) };
  const context = {
    ...(options.supported === false ? {} : { _connection: { toImpl: () => impl } }),
    newCDPSession: vi.fn(async () => client),
  };
  const page = Object.assign(new EventEmitter(), { context: () => context });
  return { page, raw, impl, client };
}

/** The reader page: serves `files` from devtools://devtools/bundled/. */
function fakeReader(files: Record<string, string>, requested: string[]) {
  return Object.assign(new EventEmitter(), {
    goto: async () => null,
    close: async () => undefined,
    evaluate: async (_fn: unknown, url: string) => {
      requested.push(url);
      const text = files[url.replace('devtools://devtools/bundled/', '')];
      return text === undefined ? null : Buffer.from(text).toString('base64');
    },
    context: () => ({
      newCDPSession: async () => ({
        send: async () => ({ revision: `@${REV}`, product: 'Chrome/153' }),
        detach: async () => undefined,
      }),
    }),
  });
}

let hostEvents: Queue.Queue<BrowserTabEvent>;
let tabs: Map<string, BrowserTabSnapshot>;
let page: ReturnType<typeof fakePage>;
let requested: string[];
let protects: string[];

function makeFakeBrowser() {
  const files = {
    'devtools_app.html': '<!doctype html><head><meta charset="utf-8"><script type="module" src="x.js"></script></head>',
    'Images/Mixed-Case.svg': '<svg/>',
  };
  const reader = fakeReader(files, requested);
  return {
    getTab: (tabId: string) => {
      const found = tabs.get(tabId);
      return found ? Effect.succeed(found) : Effect.fail(new BrowserTabNotFoundError({ tabId }));
    },
    withLiveTab: <A>(tabId: string, work: (tab: ServerTab) => Promise<A>) =>
      tabs.has(tabId)
        ? Effect.promise(() => work({ tabId, page: page.page } as unknown as ServerTab))
        : Effect.fail(new BrowserTabNotFoundError({ tabId })),
    protect: (tabId: string) =>
      Effect.sync(() => {
        protects.push(tabId);
        return () => undefined;
      }),
    devToolsReaderPage: Effect.sync(() => reader),
    get events() {
      return Stream.fromQueue(hostEvents);
    },
  } as unknown as ServerBrowser['Service'];
}

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;
let token: string;
let unregisterClosers: () => void;
const sockets: WsClient[] = [];

async function bootServer(): Promise<number> {
  scope = await Effect.runPromise(Scope.make());
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(browserDevToolsRouteLayer, { disableLogger: true }).pipe(
    Layer.provide(Layer.succeed(ServerBrowser, makeFakeBrowser())),
    Layer.provideMerge(serverLayer),
  );
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  return address.port;
}

const open = (tabId: string, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  fetch(`http://127.0.0.1:${port}/api/browser/tabs/${encodeURIComponent(tabId)}/devtools`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, ...headers },
    body: '{}',
  });

const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });

interface Client {
  readonly ws: WsClient;
  readonly next: () => Promise<string>;
  readonly closed: Promise<{ code: number; reason: string }>;
}

function connect(withToken: boolean, tabId = 'tab-1'): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/browser-devtools?tabId=${encodeURIComponent(tabId)}`, {
      headers: withToken ? { authorization: `Bearer ${token}` } : {},
    });
    sockets.push(ws);
    const messages: string[] = [];
    const waiters: Array<(message: string) => void> = [];
    ws.on('message', (data) => {
      const waiter = waiters.shift();
      if (waiter) waiter(String(data));
      else messages.push(String(data));
    });
    const closed = new Promise<{ code: number; reason: string }>((done) =>
      ws.once('close', (code, reason) => done({ code, reason: String(reason) })),
    );
    const next = () =>
      new Promise<string>((done) => {
        const message = messages.shift();
        if (message !== undefined) done(message);
        else waiters.push(done);
      });
    ws.once('open', () => resolve({ ws, next, closed }));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
  });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6049-devtools-route-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'devtools-route-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  unregisterClosers = registerRevocationClosers();
  hostEvents = Effect.runSync(Queue.unbounded<BrowserTabEvent>());
  tabs = new Map([['tab-1', snapshot('tab-1', { _tag: 'Live' } as BrowserTabSnapshot['lifecycle'])]]);
  page = fakePage();
  requested = [];
  protects = [];
  token = (await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] })).token;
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

describe('POST /api/browser/tabs/:tabId/devtools', () => {
  it('refuses a request without the mutation content type', async () => {
    const response = await open('tab-1', {});
    expect(response.status).toBe(400);
  });

  it('answers 404 tab_not_found for an unknown tab', async () => {
    const response = await open('nope');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'tab_not_found' });
  });

  it('answers 409 tab_not_live for a crashed tab without relaunching it', async () => {
    tabs.set('tab-1', snapshot('tab-1', { _tag: 'Crashed', url: 'https://a.test/', crashCount: 3 }));
    const response = await open('tab-1');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'tab_not_live' });
    expect(page.page.context().newCDPSession).not.toHaveBeenCalled();
  });

  it('answers the frontend and socket paths for a live tab', async () => {
    tabs.set('AbC 1', snapshot('AbC 1', { _tag: 'Live' } as BrowserTabSnapshot['lifecycle']));
    const response = await open('AbC 1');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      revision: REV,
      frontendPath: `/api/browser/devtools/${REV}/devtools_app.html`,
      socketPath: '/ws/browser-devtools?tabId=AbC%201',
    });
  });

  it('answers 503 devtools_unsupported when the raw session is missing', async () => {
    page = fakePage({ supported: false });
    const response = await open('tab-1');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'devtools_unsupported' });
  });

  it('answers 409 devtools_limit when the tab has 4 DevTools sockets', async () => {
    for (let i = 0; i < 4; i += 1) await connect(true);
    await vi.waitFor(() => expect(protects).toHaveLength(1));
    const response = await open('tab-1');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'devtools_limit' });
    const fifth = await connect(true);
    expect((await fifth.closed).code).toBe(4409);
  });
});

describe('GET /api/browser/devtools/:revision/*', () => {
  it('refuses a %2e%2e traversal path', async () => {
    await open('tab-1');
    expect((await get(`/api/browser/devtools/${REV}/%2e%2e/%2e%2e/etc/passwd.js`)).status).toBe(404);
    expect((await get(`/api/browser/devtools/${REV}/Images/%2e%2e/x.js`)).status).toBe(404);
  });

  it('keeps the case of the file path', async () => {
    await open('tab-1');
    const response = await get(`/api/browser/devtools/${REV}/Images/Mixed-Case.svg`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/svg+xml');
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(await response.text()).toBe('<svg/>');
    expect(requested).toContain('devtools://devtools/bundled/Images/Mixed-Case.svg');
  });

  it('serves devtools_app.html no-cache with the storage shim', async () => {
    await open('tab-1');
    const response = await get(`/api/browser/devtools/${REV}/devtools_app.html`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
    expect(await response.text()).toContain(DEVTOOLS_STORAGE_SHIM);
  });

  it('refuses a request without a credential', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/browser/devtools/${REV}/devtools_app.html`);
    expect(response.status).toBe(401);
  });

  it('passes the remote request gate for a real frontend path with an admin credential', () => {
    const request = HttpServerRequest.fromWeb(
      new Request(`http://dashboard.test/api/browser/devtools/${REV}/entrypoints/devtools_app/devtools_app.js`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    ).modify({ remoteAddress: Option.some('192.0.2.44') });
    expect(remoteGateRejection(request)).toBeNull();
  });
});

describe('GET /ws/browser-devtools', () => {
  it('refuses an upgrade without a credential', async () => {
    await expect(connect(false)).rejects.toThrow('upgrade refused: 401');
  });

  it('relays a client command to the page session and returns its reply', async () => {
    const client = await connect(true);
    client.ws.send(JSON.stringify({ id: 1, method: 'Runtime.enable', params: {} }));
    expect(JSON.parse(await client.next())).toEqual({ id: 1, result: { ok: 'Runtime.enable' } });
    expect(page.raw.send).toHaveBeenCalledWith('Runtime.enable', {});
    page.impl.emit('event', { method: 'Runtime.executionContextCreated', params: { id: 1 } });
    expect(JSON.parse(await client.next())).toEqual({ method: 'Runtime.executionContextCreated', params: { id: 1 } });
  });

  it('closes with 4404 when the tab closes', async () => {
    const client = await connect(true);
    await vi.waitFor(() => expect(protects).toHaveLength(1));
    tabs.delete('tab-1');
    Effect.runSync(Queue.offer(hostEvents, { type: 'closed', tabId: 'tab-1' } as BrowserTabEvent));
    expect((await client.closed).code).toBe(4404);
    await vi.waitFor(() => expect(page.client.detach).toHaveBeenCalled());
  });

  it('closes with 4410 when the page is replaced', async () => {
    const client = await connect(true);
    page.page.emit('close');
    expect((await client.closed).code).toBe(4410);
  });

  it('closes with 4404 for an unknown tab and 4501 when the relay cannot attach', async () => {
    const gone = await connect(true, 'nope');
    expect((await gone.closed).code).toBe(4404);
    page = fakePage({ supported: false });
    const unsupported = await connect(true);
    expect((await unsupported.closed).code).toBe(4501);
  });
});
