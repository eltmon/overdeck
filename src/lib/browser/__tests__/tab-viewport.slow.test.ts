/**
 * The viewport setting against real Chromium (PAN-6039, WI-8, D-6). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-viewport.slow.test.ts
 *
 * Under the iPhone SE preset the page lays out 375 CSS px wide and reports a coarse pointer
 * (touch emulation); back on Freeform it reports a fine one again.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Exit, Layer, Scope } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

describe('viewport presets against real Chromium (PAN-6039, WI-8)', () => {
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
      // The real pool; the test keeps its contexts to read the page the host does not expose.
      createContexts: (options) => {
        const pool = new ServerBrowserContexts(options);
        return {
          contextFor: async (profileId, isolationKey) => {
            const context = await pool.contextFor(profileId, isolationKey);
            if (!contexts.includes(context)) contexts.push(context);
            return context;
          },
          closeContext: (profileId) => pool.closeContext(profileId),
          scratchPage: (options) => pool.scratchPage(options),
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
      siteDisplay: async () => null,
      sitePermissions: memorySitePermissions(),
      certificates: memoryCertificates(),
    };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6039-viewport-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((_request, response) =>
      void response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><meta name="viewport" content="width=device-width"><title>Size</title><p>size</p>'),
    );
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

  it('lays out 375 px wide with a coarse pointer under iPhone SE, and a fine one under Freeform', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}/`, force: true }));
    await vi.waitFor(
      async () => expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Size' }),
      { timeout: 20_000, interval: 100 },
    );
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const page = contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;
    const read = () => page.evaluate(() => ({ width: innerWidth, coarse: matchMedia('(pointer: coarse)').matches }));

    await Effect.runPromise(viewer.input({ type: 'adjust', viewport: { _tag: 'Preset', presetId: 'iphone-se', orientation: 'portrait' } }));
    await vi.waitFor(async () => expect(await read()).toEqual({ width: 375, coarse: true }), { timeout: 5_000, interval: 100 });

    await Effect.runPromise(viewer.input({ type: 'adjust', viewport: { _tag: 'Freeform', width: 800, height: 600 } }));
    await vi.waitFor(async () => expect(await read()).toEqual({ width: 800, coarse: false }), { timeout: 5_000, interval: 100 });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
