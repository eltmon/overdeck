/**
 * File choosers against real Chromium (PAN-6038, WI-10, FR-8). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/file-chooser.slow.test.ts
 *
 * Clicking `<input type=file>` offers the chooser to the controller; a handoff re-offers it with
 * a new id, so the old id no longer answers; answering with one file sets `input.files[0]`.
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

const PAGE =
  '<!doctype html><title>Upload</title><style>body{margin:0}</style>' +
  '<input id="f" type="file" accept=".txt,text/plain" style="position:absolute;left:20px;top:20px;width:300px;height:40px">';

describe('file choosers against real Chromium (PAN-6038)', () => {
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
    home = mkdtempSync(join(tmpdir(), 'pan-6038-chooser-slow-'));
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

  it('offers the chooser to the controller and fills the input with the uploaded file', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6038' }, url: `${base}/` }));
    await vi.waitFor(async () => {
      expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Upload' });
    }, { timeout: 20_000, interval: 100 });
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;

    const attach = async () => {
      const scope = await Effect.runPromise(Scope.make());
      const viewer = await Effect.runPromise(
        host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
      );
      const outputs: ViewerOutput[] = [];
      return {
        send: (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message)),
        choosers: async () => {
          outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
          return outputs.filter((output): output is Extract<ViewerOutput, { type: 'fileChooser' }> => output.type === 'fileChooser');
        },
        close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
      };
    };
    const first = await attach();
    const second = await attach();

    await first.send({ type: 'mouse', action: 'down', x: 100, y: 40, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
    await first.send({ type: 'mouse', action: 'up', x: 100, y: 40, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    await vi.waitFor(async () => expect(await first.choosers()).toHaveLength(1), { timeout: 10_000, interval: 50 });
    const [offered] = await first.choosers();
    expect(offered).toMatchObject({ multiple: false, accept: '.txt,text/plain' });
    expect(await second.choosers()).toEqual([]);

    // A handoff re-offers the chooser with a new id; the old one no longer answers.
    await second.send({ type: 'takeControl' });
    await vi.waitFor(async () => expect(await second.choosers()).toHaveLength(1), { timeout: 5_000, interval: 50 });
    const [reoffered] = await second.choosers();
    expect(reoffered!.id).not.toBe(offered!.id);
    const file = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') };
    expect(await Effect.runPromise(host.answerFileChooser(tab.tabId, offered!.id, [file]))).toBe(false);

    expect(await Effect.runPromise(host.answerFileChooser(tab.tabId, reoffered!.id, [file, { ...file, name: 'extra.txt' }]))).toBe(true);
    expect(await page().evaluate(() => Array.from((document.getElementById('f') as HTMLInputElement).files ?? [], (entry) => entry.name))).toEqual([
      'notes.txt',
    ]);

    await first.close();
    await second.close();
  }, 90_000);
});
