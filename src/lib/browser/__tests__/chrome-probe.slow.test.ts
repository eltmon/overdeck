/**
 * The chrome probe against real Chromium (PAN-6039, WI-4, D-4). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/chrome-probe.slow.test.ts
 *
 * Hovering a link reaches every viewer as `linkHover`; a right-click the page prevents emits no
 * `contextmenu` probe event while one it ignores does; Ctrl+F the page handles sends no
 * `shortcut`, and on a plain page `shortcut{find}` reaches the controller.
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
import type { TabChromeFeature, ViewerOutput } from '../host-types.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

const contextMenus = vi.hoisted(() => [] as { readonly x: number; readonly y: number; readonly linkUrl: string | null }[]);

// Stands in for the context-menu feature: it records the probe's contextmenu events.
vi.mock('../tab-context-menu.js', async () => {
  const { onProbeEvent } = await import('../chrome-probe.js');
  const feature: TabChromeFeature = {
    install: async (tab) => void onProbeEvent(tab, 'contextmenu', (event) => void contextMenus.push(event)),
  };
  return { feature };
});

const BOX = 'position:absolute;left:20px;width:200px;height:40px;display:block';
const PAGES: Record<string, string> = {
  '/plain':
    '<!doctype html><title>Plain</title><style>body{margin:0}</style>' +
    `<a href="/next" style="${BOX};top:20px">next</a><p style="${BOX};top:100px">text</p>`,
  '/prevent':
    '<!doctype html><title>Prevent</title><style>body{margin:0}</style>' +
    `<a href="/next" style="${BOX};top:20px">next</a><p style="${BOX};top:100px">text</p>` +
    '<script>addEventListener("contextmenu", (event) => event.preventDefault());' +
    'addEventListener("keydown", (event) => { if ((event.ctrlKey || event.metaKey) && event.key === "f") event.preventDefault(); });</script>',
};

describe('chrome probe against real Chromium (PAN-6039, WI-4)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;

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
      siteDisplay: async () => null,
      sitePermissions: memorySitePermissions(),
      certificates: memoryCertificates(),
    };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6039-probe-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((request, response) => {
      const page = PAGES[request.url ?? ''] ?? '<!doctype html><title>Other</title>';
      response.writeHead(200, { 'content-type': 'text/html' }).end(page);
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

  const hostPromise = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
  let built: ReturnType<typeof hostPromise> | null = null;
  const host = () => (built ??= hostPromise());

  async function openAndAttach(path: string, title: string) {
    const browser = await host();
    const tab = await Effect.runPromise(browser.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}${path}`, force: true }));
    await vi.waitFor(
      async () => expect((await Effect.runPromise(browser.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title }),
      { timeout: 20_000, interval: 100 },
    );
    const scope = await Effect.runPromise(Scope.make());
    const attach = () =>
      Effect.runPromise(
        browser.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
      );
    const controller = await attach();
    const watcher = await attach();
    const outputsOf = (viewer: typeof controller) => {
      const outputs: ViewerOutput[] = [];
      return async () => {
        outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
        return outputs.filter((output) => output.type !== 'frame');
      };
    };
    const send = (message: BrowserStreamInput) => Effect.runPromise(controller.input(message));
    return {
      send,
      controllerOutputs: outputsOf(controller),
      watcherOutputs: outputsOf(watcher),
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  }

  const move = (x: number, y: number): BrowserStreamInput => ({
    type: 'mouse',
    action: 'move',
    x,
    y,
    button: 'none',
    buttons: 0,
    clickCount: 0,
    modifiers: 0,
  });
  const rightClick = async (send: (message: BrowserStreamInput) => Promise<void>, x: number, y: number) => {
    await send({ type: 'mouse', action: 'down', x, y, button: 'right', buttons: 2, clickCount: 1, modifiers: 0 });
    await send({ type: 'mouse', action: 'up', x, y, button: 'right', buttons: 0, clickCount: 1, modifiers: 0 });
  };
  const ctrlF = async (send: (message: BrowserStreamInput) => Promise<void>) => {
    await send({ type: 'key', action: 'down', key: 'f', code: 'KeyF', keyCode: 70, modifiers: 2 });
    await send({ type: 'key', action: 'up', key: 'f', code: 'KeyF', keyCode: 70, modifiers: 2 });
  };
  const hoverOutputs = (outputs: ViewerOutput[]) => outputs.filter((output) => output.type === 'linkHover');
  const shortcutOutputs = (outputs: ViewerOutput[]) => outputs.filter((output) => output.type === 'shortcut');

  it('sends linkHover to every viewer, a contextmenu event and shortcut{find} on a plain page', async () => {
    const viewer = await openAndAttach('/plain', 'Plain');
    await viewer.send(move(60, 40));
    await vi.waitFor(async () => expect(hoverOutputs(await viewer.watcherOutputs())).toEqual([{ type: 'linkHover', url: `${base}/next` }]), {
      timeout: 5_000,
      interval: 50,
    });
    await viewer.send(move(60, 300));
    await vi.waitFor(
      async () =>
        expect(hoverOutputs(await viewer.controllerOutputs())).toEqual([
          { type: 'linkHover', url: `${base}/next` },
          { type: 'linkHover', url: null },
        ]),
      { timeout: 5_000, interval: 50 },
    );

    contextMenus.length = 0;
    await rightClick(viewer.send, 60, 40);
    await vi.waitFor(() => expect(contextMenus).toEqual([expect.objectContaining({ x: 60, y: 40, linkUrl: `${base}/next` })]), {
      timeout: 5_000,
      interval: 50,
    });

    await ctrlF(viewer.send);
    await vi.waitFor(async () => expect(shortcutOutputs(await viewer.controllerOutputs())).toEqual([{ type: 'shortcut', action: 'find' }]), {
      timeout: 5_000,
      interval: 50,
    });
    expect(shortcutOutputs(await viewer.watcherOutputs())).toEqual([]);
    await viewer.close();
  }, 90_000);

  it('emits no contextmenu event and no shortcut when the page handles them', async () => {
    const viewer = await openAndAttach('/prevent', 'Prevent');
    contextMenus.length = 0;
    await rightClick(viewer.send, 60, 120);
    await ctrlF(viewer.send);
    // A hover afterwards proves the probe is live on this page, so the silence above is the page's doing.
    await viewer.send(move(60, 40));
    await vi.waitFor(async () => expect(hoverOutputs(await viewer.controllerOutputs())).toEqual([{ type: 'linkHover', url: `${base}/next` }]), {
      timeout: 5_000,
      interval: 50,
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(contextMenus).toEqual([]);
    expect(shortcutOutputs(await viewer.controllerOutputs())).toEqual([]);
    await viewer.close();
  }, 90_000);
});
