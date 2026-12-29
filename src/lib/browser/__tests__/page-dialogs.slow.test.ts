/**
 * JavaScript dialogs against real Chromium (PAN-6038, WI-8, FR-6). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/page-dialogs.slow.test.ts
 *
 * A `confirm()` reaches the viewer as a held dialog with its origin; a watcher's answer is
 * ignored; the controller's OK makes `confirm` return true; `prompt` returns the typed text.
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

// Each button runs its dialog on click and writes the answer to the title.
const PAGE =
  '<!doctype html><title>Dialogs</title><style>body{margin:0}button{position:absolute;left:20px;width:200px;height:40px}</style>' +
  '<button id="c" style="top:20px">confirm</button><button id="p" style="top:100px">prompt</button>' +
  '<script>' +
  'document.getElementById("c").onclick = () => { document.title = "confirm:" + confirm("Delete order 1042?"); };' +
  'document.getElementById("p").onclick = () => { document.title = "prompt:" + prompt("Your name?", "Ada"); };' +
  '</script>';

describe('page dialogs against real Chromium (PAN-6038)', () => {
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
      // The real pool; the test keeps its contexts to read the page title the dialogs set.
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
    home = mkdtempSync(join(tmpdir(), 'pan-6038-dialogs-slow-'));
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

  it('holds confirm and prompt for the controller and returns its answers to the page', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6038' }, url: `${base}/` }));
    const title = async () => {
      const snapshot = await Effect.runPromise(host.getTab(tab.tabId));
      return snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.title;
    };
    await vi.waitFor(async () => expect(await title()).toBe('Dialogs'), { timeout: 20_000, interval: 100 });

    const attach = async () => {
      const scope = await Effect.runPromise(Scope.make());
      const viewer = await Effect.runPromise(
        host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
      );
      const outputs: ViewerOutput[] = [];
      return {
        send: (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message)),
        dialog: async () => {
          outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
          return outputs.filter((output): output is Extract<ViewerOutput, { type: 'control' }> => output.type === 'control').at(-1)?.dialog ?? null;
        },
        close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
      };
    };
    const controller = await attach();
    const watcher = await attach();
    const click = async (y: number) => {
      // Not awaited: the click's page handler waits on the dialog, and so does the queued input.
      void controller.send({ type: 'mouse', action: 'down', x: 100, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
      void controller.send({ type: 'mouse', action: 'up', x: 100, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    };
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;
    const pageTitle = () => page().title();

    await click(40);
    await vi.waitFor(async () => {
      expect(await watcher.dialog()).toEqual({ type: 'confirm', message: 'Delete order 1042?', defaultValue: '', origin: base });
    }, { timeout: 10_000, interval: 50 });
    await watcher.send({ type: 'dialog', accept: false });
    expect(await controller.dialog()).toMatchObject({ type: 'confirm' });
    await controller.send({ type: 'dialog', accept: true });
    await vi.waitFor(async () => expect(await pageTitle()).toBe('confirm:true'), { timeout: 5_000, interval: 50 });
    expect(await controller.dialog()).toBeNull();

    await click(120);
    await vi.waitFor(async () => {
      expect(await controller.dialog()).toEqual({ type: 'prompt', message: 'Your name?', defaultValue: 'Ada', origin: base });
    }, { timeout: 10_000, interval: 50 });
    await controller.send({ type: 'dialog', accept: true, promptText: 'Grace' });
    await vi.waitFor(async () => expect(await pageTitle()).toBe('prompt:Grace'), { timeout: 5_000, interval: 50 });

    await controller.close();
    await watcher.close();
  }, 90_000);
});
