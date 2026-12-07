/**
 * Downloads against real Chromium (PAN-6039, WI-14, D-9). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-downloads.slow.test.ts
 *
 * Clicking a link to an `attachment` response saves the file in `downloads_dir`, and the tab keeps
 * showing the page it was on with a Success status.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Layer, Queue, Scope } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ViewerOutput } from '../host-types.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

const PAGE =
  '<!doctype html><title>Files</title><style>body{margin:0}</style>' +
  '<a href="/report.txt" style="position:absolute;left:20px;top:20px;width:200px;height:40px;display:block">report</a>';

describe('downloads against real Chromium (PAN-6039, WI-14)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;
  const contexts: BrowserContext[] = [];

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true, downloadsDir: join(home, 'downloads') };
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
    home = mkdtempSync(join(tmpdir(), 'pan-6039-downloads-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((request, response) => {
      if (request.url === '/report.txt') {
        return void response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' }).end('quarterly numbers');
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

  it('saves an attachment in the downloads folder and keeps the tab on its page', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}/`, force: true }));
    const status = async () => (await Effect.runPromise(host.getTab(tab.tabId))).navStatus;
    await vi.waitFor(async () => expect(await status()).toMatchObject({ _tag: 'Success', title: 'Files' }), { timeout: 20_000, interval: 100 });
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    await send({ type: 'mouse', action: 'down', x: 60, y: 40, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
    await send({ type: 'mouse', action: 'up', x: 60, y: 40, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    const outputs: ViewerOutput[] = [];
    await vi.waitFor(
      async () => {
        outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
        const latest = outputs.filter((output) => output.type === 'downloads').at(-1);
        expect(latest?.items[0]).toMatchObject({ fileName: 'report.txt', state: 'completed', sizeBytes: 17 });
      },
      { timeout: 15_000, interval: 100 },
    );
    expect(readFileSync(join(home, 'downloads', 'report.txt'), 'utf8')).toBe('quarterly numbers');
    expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/`, title: 'Files' });
    expect(contexts.length).toBeGreaterThan(0);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
