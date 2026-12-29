/**
 * `<select>` menus against real Chromium (PAN-6038, WI-7, FR-9). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/select-menu.slow.test.ts
 *
 * A press on a dropdown select offers its options and box instead of the native popup; choosing
 * sets the value and fires `change`; a multiple select keeps its native behavior; a navigation
 * withdraws the offer.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Layer, Queue, Scope } from 'effect';
import type { BrowserContext, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ViewerOutput } from '../host-types.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const PAGES: Record<string, string> = {
  '/select':
    '<!doctype html><title>Select</title><style>body{margin:0}</style>' +
    '<select id="s" style="position:absolute;left:20px;top:20px;width:200px;height:30px">' +
    '<option value="a">Alpha</option><option value="b">Bravo</option><option value="c">Charlie</option>' +
    '<option value="d">Delta</option><option value="e">Echo</option></select>' +
    '<select id="m" multiple style="position:absolute;left:20px;top:100px;width:200px;height:80px">' +
    '<option value="1">One</option><option value="2">Two</option></select>' +
    '<script>document.getElementById("s").addEventListener("change", (event) => { document.title = "changed:" + event.target.value; });</script>',
  '/other': '<!doctype html><title>Other</title><p>other</p>',
};

describe('select menus against real Chromium (PAN-6038)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;
  const contexts: BrowserContext[] = [];

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    return {
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => {
        const pool = new ServerBrowserContexts(options);
        return {
          contextFor: async (profileId, isolationKey) => {
            const context = await pool.contextFor(profileId, isolationKey);
            if (!contexts.includes(context)) contexts.push(context);
            return context;
          },
          close: () => pool.close(),
        };
      },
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
    home = mkdtempSync(join(tmpdir(), 'pan-6038-select-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((request, response) => {
      const body = PAGES[request.url ?? '/'];
      response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body ?? 'not found');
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

  it('offers a dropdown select as a menu, applies a choice, leaves a multiple select native and withdraws on navigation', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6038' }, url: `${base}/select` }));
    await vi.waitFor(async () => {
      expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Select' });
    }, { timeout: 20_000, interval: 100 });
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;

    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const outputs: ViewerOutput[] = [];
    const read = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs;
    };
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const click = async (x: number, y: number) => {
      await send({ type: 'mouse', action: 'down', x, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
      await send({ type: 'mouse', action: 'up', x, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    };
    const menus = async () =>
      (await read()).filter((output): output is Extract<ViewerOutput, { type: 'selectMenu' }> => output.type === 'selectMenu');

    // A press on the dropdown select: five labels and its box, no native popup.
    await click(100, 35);
    await vi.waitFor(async () => expect(await menus()).toHaveLength(1), { timeout: 5_000, interval: 50 });
    const [menu] = await menus();
    expect(menu!.options.map((option) => option.label)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']);
    expect(menu).toMatchObject({ selectedIndex: 0, x: 20, y: 20, width: 200, height: 30 });

    // Choosing index 2 sets the value and the page's change listener runs.
    await send({ type: 'selectMenu', id: menu!.id, index: 2 });
    await vi.waitFor(async () => {
      expect(await page().evaluate(() => [(document.getElementById('s') as HTMLSelectElement).value, document.title])).toEqual([
        'c',
        'changed:c',
      ]);
    }, { timeout: 5_000, interval: 50 });

    // A multiple select gets no menu and selects natively.
    await click(60, 108);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await menus()).toHaveLength(1);
    expect(await page().evaluate(() => (document.getElementById('m') as HTMLSelectElement).value)).toBe('1');

    // A navigation withdraws an open offer.
    await click(100, 35);
    await vi.waitFor(async () => expect(await menus()).toHaveLength(2), { timeout: 5_000, interval: 50 });
    const open = (await menus())[1]!;
    await send({ type: 'navigate', url: `${base}/other` });
    await vi.waitFor(async () => {
      expect((await read()).filter((output) => output.type === 'selectMenuClosed')).toEqual([{ type: 'selectMenuClosed', id: open.id }]);
    }, { timeout: 10_000, interval: 50 });

    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
