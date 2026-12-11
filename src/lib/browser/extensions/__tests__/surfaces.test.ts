import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../internal-token.js';
import { browserExtensionSurfaceRouteLayer } from '../../../../dashboard/server/routes/browser-extension-surface.js';
import { _resetDashboardSessionTokenForTests } from '../../../../dashboard/server/routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../../../../dashboard/server/routes/origin-validation.js';
import type { ServerTab } from '../../host-types.js';
import type { PartitionExtensionRuntime } from '../partition-runtime.js';
import { attachSurface, clampSurfaceSize, openPopup, type SurfaceDeps } from '../surfaces.js';

// PAN-6048 WI-15: extension popups and side panels (§5.10, D-13, D-14, D-15).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';

/** A tab whose page session is a fake in-process Playwright session; records every command. */
function fakeTab(controller: string | null = 'viewer-1') {
  const pageCommands: Array<[string, unknown]> = [];
  const childCommands: Array<[string, unknown]> = [];
  let childListener: ((method: string, params: unknown) => void) | null = null;
  const child = {
    _sessionId: 'child',
    send: vi.fn(async (method: string, params?: unknown) => void childCommands.push([method, params])),
    createChildSession: vi.fn(),
    dispose: vi.fn(),
  };
  const raw = {
    _sessionId: 'page-sid',
    send: vi.fn(async (method: string, params?: unknown) => {
      pageCommands.push([method, params]);
      return method === 'Target.attachToTarget' ? { sessionId: `child-of-${(params as { targetId: string }).targetId}` } : {};
    }),
    createChildSession: vi.fn((_id: string, listener: (method: string, params: unknown) => void) => {
      childListener = listener;
      return child;
    }),
    dispose: vi.fn(),
  };
  const impl = Object.assign(new EventEmitter(), { _session: raw });
  const context = { _connection: { toImpl: () => impl } };
  const page = Object.assign(new EventEmitter(), { context: () => context });
  const tab = {
    tabId: 'tab-1',
    page,
    pageGeneration: 1,
    cdp: { send: vi.fn(async () => undefined) },
    control: { controller },
    viewerSet: new Set(),
    closing: false,
  } as unknown as ServerTab;
  return { tab, pageCommands, childCommands, frame: (params: unknown) => childListener?.('Page.screencastFrame', params) };
}

/** A partition whose browser session answers Target.getTargets with the next popup target. */
function fakeRuntime(popupTargets: string[]) {
  const browserCommands: Array<[string, unknown]> = [];
  let shown: string[] = [];
  const session = {
    send: vi.fn(async (method: string, params?: unknown) => {
      browserCommands.push([method, params]);
      if (method !== 'Target.getTargets') return {};
      return { targetInfos: shown.map((targetId) => ({ targetId, type: 'page', url: `chrome-extension://${A}/popup.html` })) };
    }),
    detach: async () => undefined,
  };
  const runtime = { session: () => session, profileId: 'default' } as unknown as PartitionExtensionRuntime;
  const click = async () => {
    const next = popupTargets.shift();
    if (next) shown = [...shown, next];
  };
  return { runtime, browserCommands, click };
}

const deps: SurfaceDeps = {
  newPageSession: async (page) => ({ detach: async () => undefined, page }) as never,
  resolveRaw: (context) => {
    const impl = (context as unknown as { _connection: { toImpl: () => { _session: unknown } } })._connection.toImpl();
    return { impl: impl as never, session: impl._session as never };
  },
  now: () => performance.now(),
  sleep: async () => undefined,
};

const surfaceInput = (tab: ServerTab, runtime: PartitionExtensionRuntime) => ({ tab, runtime, extensionId: A, name: 'Probe', viewerId: 'viewer-1', sidePanelPage: null });

describe('extension surfaces', () => {
  it('clamps popup and side-panel sizes', () => {
    expect(clampSurfaceSize('popup', 1000, 900)).toEqual({ width: 800, height: 600 });
    expect(clampSurfaceSize('popup', 10, 10)).toEqual({ width: 25, height: 25 });
    expect(clampSurfaceSize('sidePanel', 900, 700)).toEqual({ width: 640, height: 700 });
    expect(clampSurfaceSize('sidePanel', 100, 700).width).toBe(280);
  });

  it('closes the first popup with reason replaced when a second opens in the partition', async () => {
    const { tab } = fakeTab();
    const { runtime, browserCommands, click } = fakeRuntime(['popup-1', 'popup-2']);
    const first = await openPopup(surfaceInput(tab, runtime), click, deps);
    const closed = vi.fn();
    first!.subscribe({ frame: () => undefined, size: () => undefined, closed });
    const second = await openPopup(surfaceInput(tab, runtime), click, deps);
    expect(second?.targetId).toBe('popup-2');
    expect(closed).toHaveBeenCalledWith('replaced');
    expect(browserCommands).toContainEqual(['Target.closeTarget', { targetId: 'popup-1' }]);
  });

  it('reports a 1000x900 frame as 800x600 and acks it after the client acks', async () => {
    const { tab, childCommands, frame } = fakeTab();
    const { runtime } = fakeRuntime([]);
    const surface = await attachSurface({ ...surfaceInput(tab, runtime), target: { targetId: 'popup-1', type: 'page', url: '' }, kind: 'popup' }, deps);
    const sizes: Array<[number, number]> = [];
    const frames: Buffer[] = [];
    surface.subscribe({ frame: (jpeg) => frames.push(jpeg), size: (width, height) => sizes.push([width, height]), closed: () => undefined });
    frame({ data: Buffer.from('jpeg').toString('base64'), sessionId: 7, metadata: { deviceWidth: 1000, deviceHeight: 900 } });
    expect(sizes.at(-1)).toEqual([800, 600]);
    expect(frames).toHaveLength(1);
    expect(childCommands.some(([method]) => method === 'Page.screencastFrameAck')).toBe(false);
    surface.ackFrame();
    expect(childCommands).toContainEqual(['Page.screencastFrameAck', { sessionId: 7 }]);
  });

  it('clamps a side-panel resize of 900 to 640', async () => {
    const { tab, childCommands } = fakeTab();
    const { runtime } = fakeRuntime([]);
    const surface = await attachSurface({ ...surfaceInput(tab, runtime), target: { targetId: 'side-1', type: 'page', url: '' }, kind: 'sidePanel' }, deps);
    expect(await surface.resize(900, 700)).toEqual({ width: 640, height: 700 });
    expect(childCommands.at(-1)).toEqual(['Emulation.setDeviceMetricsOverride', { width: 640, height: 700, deviceScaleFactor: 2, mobile: false }]);
  });

  it('drops input from a viewer that is not the tab controller', async () => {
    const { tab, childCommands } = fakeTab('viewer-2');
    const { runtime } = fakeRuntime([]);
    const surface = await attachSurface({ ...surfaceInput(tab, runtime), target: { targetId: 'popup-1', type: 'page', url: '' }, kind: 'popup' }, deps);
    const mouse = { type: 'mouse', action: 'down', x: 5, y: 5, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 } as const;
    expect(await surface.input(mouse)).toBe(false);
    expect(childCommands.some(([method]) => method.startsWith('Input.'))).toBe(false);
    (tab.control as { controller: string }).controller = 'viewer-1';
    expect(await surface.input(mouse)).toBe(true);
    expect(childCommands.at(-1)?.[0]).toBe('Input.dispatchMouseEvent');
  });

  it('attaches through the page session and never sends Target.attachToTarget on the browser session', async () => {
    const { tab, pageCommands } = fakeTab();
    const { runtime, browserCommands, click } = fakeRuntime(['popup-1']);
    await openPopup(surfaceInput(tab, runtime), click, deps);
    expect(pageCommands).toContainEqual(['Target.attachToTarget', { targetId: 'popup-1', flatten: true }]);
    expect(browserCommands.map(([method]) => method)).not.toContain('Target.attachToTarget');
    expect(new Set(browserCommands.map(([method]) => method))).toEqual(new Set(['Target.getTargets']));
  });
});

describe('GET /ws/browser-extension', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let scope: Scope.Closeable;
  let port: number;
  let token: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-6048-surface-route-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'surface-route-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    _resetAccessTokensForTests();
    token = (await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] })).token;
    scope = await Effect.runPromise(Scope.make());
    const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
    const app = HttpRouter.serve(browserExtensionSurfaceRouteLayer, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer));
    const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
    const address = Context.get(context, HttpServer.HttpServer).address;
    if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
    port = address.port;
  });

  afterEach(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    _resetInternalTokenCacheForTests();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  it('closes a socket for an unknown surface with 4404', async () => {
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/browser-extension?tabId=tab-1&surfaceId=nope`, { headers: { authorization: `Bearer ${token}` } });
    const code = await new Promise<number>((resolve, reject) => {
      ws.once('close', (closeCode) => resolve(closeCode));
      ws.once('unexpected-response', (_request, response) => reject(new Error(`upgrade refused: ${response.statusCode}`)));
    });
    expect(code).toBe(4404);
  });
});
