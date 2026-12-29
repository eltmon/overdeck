/**
 * External-app links against real Chromium (PAN-6038, WI-11, FR-10, checkpoint CP-C). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/external-app.slow.test.ts
 *
 * CP-C: `Page.frameRequestedNavigation` fires in headless Chromium for both a `mailto:` link
 * click and a script `location.href = 'slack://open'`. Each reaches the controller as an
 * `externalApp` prompt; `javascript:` and `file:` links prompt nothing; Cancel closes the prompt;
 * the page URL never changes.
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
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const LINK = 'position:absolute;left:20px;width:200px;height:30px;display:block';
const PAGE =
  '<!doctype html><title>Apps</title><style>body{margin:0}</style>' +
  `<a href="mailto:ada@example.com" style="${LINK};top:20px">mail</a>` +
  `<button onclick="location.href='slack://open'" style="${LINK};top:70px">slack</button>` +
  `<a href="javascript:void(0)" style="${LINK};top:120px">js</a>` +
  `<a href="file:///etc/hosts" style="${LINK};top:170px">file</a>`;

describe('external-app links against real Chromium (PAN-6038, CP-C)', () => {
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
    };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6038-external-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((_request, response) => void response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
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

  it('prompts for mailto and slack links, ignores javascript and file links, and never moves the page', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6038' }, url: `${base}/` }));
    const status = async () => (await Effect.runPromise(host.getTab(tab.tabId))).navStatus;
    await vi.waitFor(async () => expect(await status()).toMatchObject({ _tag: 'Success', title: 'Apps' }), { timeout: 20_000, interval: 100 });

    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const outputs: ViewerOutput[] = [];
    const read = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs;
    };
    const prompts = async () =>
      (await read()).filter((output): output is Extract<ViewerOutput, { type: 'externalApp' }> => output.type === 'externalApp');
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const click = async (y: number) => {
      await send({ type: 'mouse', action: 'down', x: 100, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
      await send({ type: 'mouse', action: 'up', x: 100, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    };

    await click(35);
    await vi.waitFor(async () => expect(await prompts()).toHaveLength(1), { timeout: 5_000, interval: 50 });
    const [mail] = await prompts();
    expect(mail).toMatchObject({ scheme: 'mailto', url: 'mailto:ada@example.com', origin: base });
    await send({ type: 'externalApp', id: mail!.id, open: false });
    await vi.waitFor(async () => {
      expect((await read()).filter((output) => output.type === 'externalAppClosed')).toEqual([{ type: 'externalAppClosed', id: mail!.id }]);
    }, { timeout: 5_000, interval: 50 });

    await click(85);
    await vi.waitFor(async () => expect(await prompts()).toHaveLength(2), { timeout: 5_000, interval: 50 });
    expect((await prompts())[1]).toMatchObject({ scheme: 'slack', url: 'slack://open' });

    await click(135);
    await click(185);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await prompts()).toHaveLength(2);
    expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/`, title: 'Apps' });

    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
