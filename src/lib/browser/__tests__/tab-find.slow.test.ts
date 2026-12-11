/**
 * Find in page against real Chromium (PAN-6039, WI-11, D-8, checkpoint CP-F). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-find.slow.test.ts
 *
 * CP-F: ranges registered in `CSS.highlights` from the `overdeck-chrome` isolated world paint
 * (a screenshot of a match changes), and the page's DOM never changes. Matches inside an open
 * shadow root count; findNext wraps.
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
import { evaluateInChromeWorld } from '../chrome-probe.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ViewerOutput } from '../host-types.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

const PAGE =
  '<!doctype html><title>Find</title><style>body{font:20px sans-serif;margin:20px}</style>' +
  '<p id="first">hello world</p><p>Say HELLO again</p><div id="host"></div>' +
  '<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<p>shadow hello</p>";</script>';

describe('find in page against real Chromium (PAN-6039, CP-F)', () => {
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
    home = mkdtempSync(join(tmpdir(), 'pan-6039-find-slow-'));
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

  it('finds three matches, wraps, paints highlights from the isolated world and leaves the DOM alone', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}/`, force: true }));
    await vi.waitFor(
      async () => expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Find' }),
      { timeout: 20_000, interval: 100 },
    );
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;
    const cdp = await page().context().newCDPSession(page());
    const inWorld = (expression: string) => evaluateInChromeWorld({ cdp } as never, expression);
    const outputs: ViewerOutput[] = [];
    const results = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs.filter((output): output is Extract<ViewerOutput, { type: 'findResult' }> => output.type === 'findResult');
    };
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const domBefore = await page().evaluate(() => document.documentElement.outerHTML);
    const firstMatch = { x: 20, y: 20, width: 60, height: 30 };
    const before = await page().screenshot({ clip: firstMatch });

    await send({ type: 'find', text: 'hello', forward: true, findNext: false });
    await vi.waitFor(async () => expect((await results()).at(-1)).toMatchObject({ total: 3, activeIndex: 0 }), { timeout: 5_000, interval: 50 });
    expect(await inWorld('CSS.highlights.has("overdeck-find") && CSS.highlights.get("overdeck-find").size')).toBe(3);
    expect(Buffer.compare(before, await page().screenshot({ clip: firstMatch }))).not.toBe(0);

    await send({ type: 'find', text: 'hello', forward: true, findNext: true });
    await send({ type: 'find', text: 'hello', forward: true, findNext: true });
    await vi.waitFor(async () => expect((await results()).at(-1)).toMatchObject({ activeIndex: 2 }), { timeout: 5_000, interval: 50 });
    await send({ type: 'find', text: 'hello', forward: true, findNext: true });
    await vi.waitFor(async () => expect((await results()).at(-1)).toMatchObject({ activeIndex: 0 }), { timeout: 5_000, interval: 50 });

    await send({ type: 'findStop' });
    await vi.waitFor(async () => expect(await inWorld('CSS.highlights.has("overdeck-find")')).toBe(false), { timeout: 5_000, interval: 50 });
    expect(await page().evaluate(() => document.documentElement.outerHTML)).toBe(domBefore);
    expect(Buffer.compare(before, await page().screenshot({ clip: firstMatch }))).toBe(0);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
