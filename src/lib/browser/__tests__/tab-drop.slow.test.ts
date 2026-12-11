/**
 * Dropping files on a page against real Chromium (PAN-6039, WI-16, D-19, checkpoint CP-D). Run
 * after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-drop.slow.test.ts
 *
 * CP-D: `Input.dispatchDragEvent` with `data.files` delivers `File`s to the page's drop listener,
 * with the file's name and size.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { dropFiles, takeDropTicket } from '../tab-drop.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

const PAGE =
  '<!doctype html><title>Drop</title><style>body{margin:0}#zone{position:absolute;left:0;top:0;width:400px;height:300px}</style>' +
  '<div id="zone">drop here</div><script>' +
  'const zone = document.getElementById("zone");' +
  'zone.addEventListener("dragover", (event) => event.preventDefault());' +
  'zone.addEventListener("drop", (event) => { event.preventDefault();' +
  ' window.dropped = [...event.dataTransfer.files].map((file) => ({ name: file.name, size: file.size })); });' +
  '</script>';

describe('dropping files against real Chromium (PAN-6039, CP-D)', () => {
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
    home = mkdtempSync(join(tmpdir(), 'pan-6039-drop-slow-'));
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

  it("delivers a dropped file's name and size to the page's drop listener", async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}/`, force: true }));
    await vi.waitFor(
      async () => expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Drop' }),
      { timeout: 20_000, interval: 100 },
    );
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    await send({ type: 'dropStart', x: 100, y: 100, count: 1 });
    let ticketId: string | undefined;
    await vi.waitFor(async () => {
      const outputs: ViewerOutput[] = await Effect.runPromise(Queue.clear(viewer.output));
      ticketId = outputs.find((output) => output.type === 'dropTicket')?.id ?? ticketId;
      expect(ticketId).toBeDefined();
    });
    const taken = takeDropTicket(tab.tabId, ticketId!);
    if (typeof taken === 'string') throw new Error(`no ticket: ${taken}`);
    const dir = join(home, 'drop');
    mkdirSync(join(dir, '0.d'), { recursive: true });
    const path = join(dir, '0.d', 'abc.txt');
    writeFileSync(path, 'abc');
    await dropFiles(taken.tab, taken.ticket, [path], dir);
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;
    await vi.waitFor(
      async () => expect(await page().evaluate(() => (window as unknown as { dropped?: unknown }).dropped)).toEqual([{ name: 'abc.txt', size: 3 }]),
      { timeout: 5_000, interval: 100 },
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
