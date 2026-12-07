/**
 * Design Mode against real Chromium (PAN-6040, WI-11, checkpoint CP-D). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/design-session.slow.test.ts
 *
 * CP-D: `Runtime.addBinding` with `executionContextName` reaches the overlay's isolated world, so a
 * pointer move over a button comes back as a `designState` whose hover names the button. A click
 * then selects it and the page's own click listener never runs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserDesignStateOutput, BrowserStreamInput } from '@overdeck/contracts';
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
  '<!doctype html><title>Design</title><style>body{margin:0}</style>' +
  '<button id="pay" class="btn primary" style="position:absolute;left:40px;top:40px;width:160px;height:40px">Pay</button>' +
  '<script>document.getElementById("pay").addEventListener("click", () => { document.title = "clicked"; });</script>';

describe('Design Mode against real Chromium (PAN-6040 CP-D)', () => {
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
      sitePermissions: { listPermissions: async () => [], getPermission: async () => null, setPermission: async () => undefined },
      certificates: { probe: async () => null },
    };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6040-design-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((_request, response) => {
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

  it('reports the hovered button through the binding and selects it on click', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6040' }, url: `${base}/`, force: true }));
    await vi.waitFor(async () => {
      expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Design' });
    }, { timeout: 20_000, interval: 100 });
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;

    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const outputs: ViewerOutput[] = [];
    const states = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs.filter((output): output is BrowserDesignStateOutput => output.type === 'designState');
    };
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const mouse = (action: 'move' | 'down' | 'up', x: number, y: number) =>
      send({
        type: 'mouse',
        action,
        x,
        y,
        button: action === 'move' ? 'none' : 'left',
        buttons: action === 'down' ? 1 : 0,
        clickCount: action === 'move' ? 0 : 1,
        modifiers: 0,
      });

    await send({ type: 'designStart', tool: 'select', theme: { ring: '#2563eb', ringForeground: '#ffffff', labelFont: 'monospace' } });
    await vi.waitFor(async () => expect((await states()).at(-1)).toMatchObject({ active: true, unsupported: null }), {
      timeout: 10_000,
      interval: 50,
    });

    // CP-D: the move reaches the overlay as a trusted page event and comes back through the binding.
    await mouse('move', 120, 60);
    await vi.waitFor(async () => {
      const hover = (await states()).at(-1)?.hover;
      expect(hover?.label.startsWith('button')).toBe(true);
    }, { timeout: 10_000, interval: 50 });
    expect((await states()).at(-1)!.hover!.label).toBe('button#pay.btn.primary');

    await mouse('down', 120, 60);
    await mouse('up', 120, 60);
    await vi.waitFor(async () => {
      expect((await states()).at(-1)?.selection.map((target) => target.label)).toEqual(['button#pay.btn.primary']);
    }, { timeout: 10_000, interval: 50 });
    expect(await page().title()).toBe('Design');

    await send({ type: 'designStop' });
    await vi.waitFor(async () => expect((await states()).at(-1)).toMatchObject({ active: false, ended: { reason: 'stopped' } }), {
      timeout: 10_000,
      interval: 50,
    });
    expect(await page().evaluate(() => document.documentElement.hasAttribute('data-overdeck-design-tool'))).toBe(false);

    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
