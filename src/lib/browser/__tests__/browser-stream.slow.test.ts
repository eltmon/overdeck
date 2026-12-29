/**
 * CP-2 (PAN-6038, WI-12, NFR-2): input-to-frame latency of `/ws/browser` on a localhost viewer
 * at 1920x1080, through the real route, the real host and real Chromium. Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/browser-stream.slow.test.ts
 *
 * Each sample sends a `mouse move` to a page whose mousemove handler repaints the whole
 * viewport, and times the first frame that arrives after it. p50 and p95 print to stdout for
 * the "CP-2 result" in docs/BROWSER-ARCHITECTURE.md.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { WebSocket as WsClient } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { browserStreamRouteLayer } from '../../../dashboard/server/routes/browser-stream.js';
import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../access-tokens.js';
import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { _resetInternalTokenCacheForTests } from '../../internal-token.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const SAMPLES = 20;
const WIDTH = 1920;
const HEIGHT = 1080;
const PAGE =
  '<!doctype html><title>Latency</title><style>html,body{margin:0;height:100%}</style>' +
  '<script>let n = 0; addEventListener("mousemove", () => { document.body.style.background = n++ % 2 ? "#e33" : "#33e"; });</script>';

const percentile = (sorted: readonly number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;

describe('/ws/browser input-to-frame latency against real Chromium (CP-2)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let pages: Server;
  let base: string;
  let scope: Scope.Closeable;
  let port: number;
  let browser: ServerBrowser['Service'];

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    return {
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => new ServerBrowserContexts(options),
      store: EMPTY_TAB_STORE,
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6038-stream-slow-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stream-slow-internal-token';
    _resetInternalTokenCacheForTests();
    _resetAccessTokensForTests();
    closeOverdeckDatabase();
    pages = createServer((_request, response) => void response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
    await new Promise<void>((resolve) => pages.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(pages.address() as AddressInfo).port}`;
    scope = await Effect.runPromise(Scope.make());
    const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
    const host = Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer));
    const app = HttpRouter.serve(browserStreamRouteLayer, { disableLogger: true }).pipe(Layer.provideMerge(host), Layer.provideMerge(serverLayer));
    const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
    const address = Context.get(context, HttpServer.HttpServer).address;
    if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
    port = address.port;
    browser = Context.get(context, ServerBrowser);
  }, 60_000);

  afterAll(async () => {
    await stopServerBrowser();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    pages.closeAllConnections();
    await new Promise((resolve) => pages.close(resolve));
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    closeOverdeckDatabase();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('prints p50 and p95 for a 1920x1080 viewer', async () => {
    const tab = await Effect.runPromise(
      browser.openTab({ owner: { kind: 'issue', issueId: 'PAN-6038' }, url: `${base}/` }),
    );
    const { token } = await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] });
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/browser?tabId=${tab.tabId}&maxWidth=${WIDTH}&maxHeight=${HEIGHT}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.binaryType = 'arraybuffer';
    let lastFrameAt = 0;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      ws.send(JSON.stringify({ type: 'ack' }));
      if ((data as ArrayBuffer).byteLength > 0) lastFrameAt = performance.now();
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'resize', width: WIDTH, height: HEIGHT }));
    // Let the page load and the first frames settle.
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    const samples: number[] = [];
    for (let sample = 0; sample < SAMPLES; sample++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const sentAt = performance.now();
      ws.send(
        JSON.stringify({ type: 'mouse', action: 'move', x: 100 + sample * 40, y: 300 + sample * 10, button: 'none', buttons: 0, clickCount: 0, modifiers: 0 }),
      );
      const deadline = sentAt + 5_000;
      while (lastFrameAt <= sentAt && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
      if (lastFrameAt > sentAt) samples.push(lastFrameAt - sentAt);
    }
    ws.close();
    const sorted = [...samples].sort((left, right) => left - right);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    console.log(
      `CP-2 /ws/browser input-to-frame at ${WIDTH}x${HEIGHT}: samples=${samples.length} p50=${p50.toFixed(1)} ms p95=${p95.toFixed(1)} ms ` +
        `(min ${sorted[0]!.toFixed(1)}, max ${sorted.at(-1)!.toFixed(1)})`,
    );
    expect(samples).toHaveLength(SAMPLES);
    expect(Number.isFinite(p95)).toBe(true);
  }, 120_000);
});
