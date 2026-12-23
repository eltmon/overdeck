/**
 * The restore after a disconnect against real Chromium (PAN-6951 WI-4, FR-1, FR-8). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-control-restore.slow.test.ts
 *
 * The fixture page has one large button whose `onclick` calls `fetch('/hit')`; the local server
 * records each hit. A and B attach; A's scope closes; B's click while the tab is still unclaimed
 * is dropped; CONTROL_RESTORE_DELAY_MS later, B is the sole operating viewer and gets control;
 * B's next click reaches the page exactly once.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Layer, Queue, Scope } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ViewerOutput } from '../host-types.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const BUTTON = 'position:absolute;left:0;top:0;width:800px;height:800px';
const PAGE = `<!doctype html><title>Click</title><style>body{margin:0}</style><button id="b" onclick="fetch('/hit')" style="${BUTTON}">Click</button>`;

describe('control restore against real Chromium (PAN-6951 WI-4)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;
  let hits: string[];

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    return defaultServerBrowserDeps({
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => new ServerBrowserContexts(options),
      store: EMPTY_TAB_STORE,
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      navigationPolicy: async () => ({ trustedOrigins: [], ports: [], blockedHosts: [], privateNetwork: 'loopback' }),
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    });
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6951-restore-slow-'));
    process.env.OVERDECK_HOME = home;
    hits = [];
    server = createServer((request, response) => {
      if (request.url === '/hit') {
        hits.push(request.url);
        response.writeHead(200).end('ok');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await stopServerBrowser();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('restores control to the sole remaining viewer, whose click then reaches the page exactly once', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6951' }, url: `${base}/` }));
    const status = async () => (await Effect.runPromise(host.getTab(tab.tabId))).navStatus;
    await vi.waitFor(async () => expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/`, title: 'Click' }), {
      timeout: 20_000,
      interval: 100,
    });

    const attach = async () => {
      const scope = await Effect.runPromise(Scope.make());
      const viewer = await Effect.runPromise(
        host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
      );
      const outputs: ViewerOutput[] = [];
      const read = async () => {
        outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
        return outputs;
      };
      const control = async () => (await read()).filter((output): output is Extract<ViewerOutput, { type: 'control' }> => output.type === 'control').at(-1);
      const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
      const click = async () => {
        await send({ type: 'mouse', action: 'down', x: 100, y: 100, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
        await send({ type: 'mouse', action: 'up', x: 100, y: 100, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
      };
      return { control, click, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
    };

    const a = await attach();
    const b = await attach();

    await a.close();
    await b.click();
    await vi.waitFor(async () => expect(await b.control()).toMatchObject({ controller: 'you' }), { timeout: 10_000, interval: 100 });
    expect(hits).toEqual([]);

    await b.click();
    await vi.waitFor(async () => expect(hits).toHaveLength(1), { timeout: 5_000, interval: 100 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hits).toHaveLength(1);
  }, 60_000);
});
