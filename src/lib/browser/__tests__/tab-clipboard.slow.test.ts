/**
 * Clipboard against real Chromium (PAN-6039, WI-18, D-10). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-clipboard.slow.test.ts
 *
 * Copy-out: with text selected, `editCommand copy` makes the page copy and the controller gets
 * `clipboard{text}`. Rich paste: a contenteditable's paste handler reads the HTML from
 * clipboardData; a plain input with no handler gets the text typed in.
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
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

const PAGE =
  '<!doctype html><title>Clip</title><p id="text">Order 1042</p>' +
  '<div id="rich" contenteditable="true">rich</div><input id="plain">' +
  '<script>document.getElementById("rich").addEventListener("paste", (event) => {' +
  ' event.preventDefault(); window.pastedHtml = event.clipboardData.getData("text/html"); });</script>';

describe('clipboard against real Chromium (PAN-6039, WI-18)', () => {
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
    home = mkdtempSync(join(tmpdir(), 'pan-6039-clipboard-slow-'));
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

  it('copies the selection out, and pastes HTML to a handler and text to a plain input', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}/`, force: true }));
    await vi.waitFor(
      async () => expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Clip' }),
      { timeout: 20_000, interval: 100 },
    );
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;
    const outputs: ViewerOutput[] = [];
    const clipboards = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs.filter((output) => output.type === 'clipboard');
    };

    await page().evaluate(() => {
      for (const type of ['copy', 'cut']) {
        const data = new DataTransfer();
        data.setData('text/plain', `synthetic ${type}`);
        window.dispatchEvent(new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true }));
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await clipboards()).toEqual([]);

    await page().evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('text')!);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await send({ type: 'editCommand', command: 'copy' });
    await vi.waitFor(async () => expect(await clipboards()).toEqual([{ type: 'clipboard', text: 'Order 1042' }]), { timeout: 5_000, interval: 100 });

    await page().evaluate(() => document.getElementById('rich')!.focus());
    await send({ type: 'paste', text: 'x', html: '<b>x</b>' });
    await vi.waitFor(async () => expect(await page().evaluate(() => (window as unknown as { pastedHtml?: string }).pastedHtml)).toBe('<b>x</b>'), {
      timeout: 5_000,
      interval: 100,
    });

    await page().evaluate(() => document.getElementById('plain')!.focus());
    await send({ type: 'paste', text: 'abc' });
    await vi.waitFor(async () => expect(await page().evaluate(() => (document.getElementById('plain') as HTMLInputElement).value)).toContain('abc'), {
      timeout: 5_000,
      interval: 100,
    });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
