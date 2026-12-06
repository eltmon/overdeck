/**
 * Dashboard hand-off against real Chromium (PAN-6219, WI-7, FR-1, FR-3, FR-5). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/dashboard-handoff.slow.test.ts
 *
 * A stand-in dashboard (`startBlockedListener`) is the policy's trusted origin, so every layer
 * (PAC, context routing, `setBlockedURLs`, the document Fetch check) blocks it. The fixture page
 * links to it five ways (one inside an open shadow root), plus a button that focuses the
 * allow-listed link for the Enter case.
 *
 * Result (2026-12-06, Chrome for Testing 153.0.8010.12 / chromium-1243, playwright-core 1.63.0,
 * through the real host and viewer input): the shipped path is the planned one, a
 * document-start script in the `overdeck-handoff` world with the world-scoped binding added
 * before the tab's first navigation. No fallback was needed.
 *
 * | Case                                        | dashboardHandoff | Tab after 1 s       | Dashboard hits |
 * | ------------------------------------------- | ---------------- | ------------------- | -------------- |
 * | (1) viewer click on `/bots?connect=hermes`  | one              | fixture page        | 0              |
 * | (5) viewer Enter on the focused link        | one              | fixture page        | 0              |
 * | (6) viewer click on a link in a shadow root | one              | fixture page        | 0              |
 * | (4) viewer click on a `target=_blank` link  | none on opener   | fixture page        | 0              |
 * | (3) page script `a.click()` (untrusted)     | none             | blocked by policy   | 0              |
 * | (2) viewer click on `/settings`             | none             | `LoadFailed`        | 0              |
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
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

import { startBlockedListener } from '../../../../tests/fixtures/browser/pan-6042-agent-fixture.mjs';

interface Blocked {
  readonly port: number;
  readonly hits: string[];
  readonly close: () => Promise<void>;
}

const LINK = 'position:absolute;left:20px;width:200px;height:30px;display:block';
const page = (dashboard: string) =>
  '<!doctype html><title>Links</title><style>body{margin:0}</style>' +
  `<a id="l1" href="${dashboard}/bots?connect=hermes" style="${LINK};top:20px">bots</a>` +
  `<a href="${dashboard}/settings" style="${LINK};top:70px">settings</a>` +
  `<button onclick="document.getElementById('l1').click()" style="${LINK};top:120px">script</button>` +
  `<a href="${dashboard}/bots?connect=hermes" target="_blank" style="${LINK};top:170px">blank</a>` +
  `<button onclick="document.getElementById('l1').focus()" style="${LINK};top:220px">focus</button>` +
  `<div id="host" style="${LINK};top:270px"></div>` +
  `<script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ` +
  `'<a href="${dashboard}/bots?connect=claude" style="display:block;width:200px;height:30px">shadow</a>'</script>`;

describe('dashboard hand-off against real Chromium (PAN-6219, WI-7)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let blocked: Blocked;
  let base: string;

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    return defaultServerBrowserDeps({
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => new ServerBrowserContexts(options),
      store: EMPTY_TAB_STORE,
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      navigationPolicy: async () => ({
        trustedOrigins: [`http://127.0.0.1:${blocked.port}`],
        ports: [blocked.port],
        blockedHosts: [],
        privateNetwork: 'loopback',
      }),
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    });
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6219-handoff-slow-'));
    process.env.OVERDECK_HOME = home;
    blocked = (await startBlockedListener()) as Blocked;
    const html = page(`http://127.0.0.1:${blocked.port}`);
    server = createServer((_request, response) => void response.writeHead(200, { 'content-type': 'text/html' }).end(html));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await stopServerBrowser();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await blocked.close();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('prompts for a viewer click or Enter on the allow-listed link only, and never reaches the dashboard', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6219' }, url: `${base}/`, force: true }));
    const status = async () => (await Effect.runPromise(host.getTab(tab.tabId))).navStatus;
    const onFixture = async () =>
      vi.waitFor(async () => expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/`, title: 'Links' }), {
        timeout: 20_000,
        interval: 100,
      });
    await onFixture();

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
      (await read()).filter((output): output is Extract<ViewerOutput, { type: 'dashboardHandoff' }> => output.type === 'dashboardHandoff');
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const click = async (y: number) => {
      await send({ type: 'mouse', action: 'down', x: 100, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
      await send({ type: 'mouse', action: 'up', x: 100, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    };
    const pause = () => new Promise((resolve) => setTimeout(resolve, 1_000));

    // (1) The viewer's click on the allow-listed link: one prompt, the tab stays, nothing reaches the dashboard.
    await click(35);
    await vi.waitFor(async () => expect(await prompts()).toHaveLength(1), { timeout: 5_000, interval: 50 });
    expect((await prompts())[0]).toMatchObject({ route: 'bots', connect: 'hermes', origin: base });
    await pause();
    expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/` });
    expect(blocked.hits).toEqual([]);

    // (5) Enter on the focused allow-listed link: one more prompt, the tab stays.
    await click(235);
    await send({ type: 'key', action: 'down', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r', modifiers: 0 });
    await send({ type: 'key', action: 'up', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 });
    await vi.waitFor(async () => expect(await prompts()).toHaveLength(2), { timeout: 5_000, interval: 50 });
    await pause();
    expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/` });

    // (6) A link inside an open shadow root prompts like a light-DOM link.
    await click(285);
    await vi.waitFor(async () => expect(await prompts()).toHaveLength(3), { timeout: 5_000, interval: 50 });
    expect((await prompts())[2]).toMatchObject({ route: 'bots', connect: 'claude' });
    expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/` });

    // (4) A target=_blank link opens a popup and never prompts on the opener.
    await click(185);
    await pause();
    expect(await prompts()).toHaveLength(3);
    expect(await status()).toMatchObject({ _tag: 'Success', url: `${base}/` });

    // (3) The page's own script `a.click()` is untrusted: no prompt, and the policy blocks it.
    await click(135);
    await vi.waitFor(async () => expect(await status()).toMatchObject({ _tag: 'LoadFailed' }), { timeout: 10_000, interval: 100 });
    await pause();
    expect(await prompts()).toHaveLength(3);
    await send({ type: 'navigate', url: `${base}/` });
    await onFixture();

    // (2) A dashboard link off the allow-list: no prompt, the policy's blocked load error.
    await click(85);
    await vi.waitFor(async () => expect(await status()).toMatchObject({ _tag: 'LoadFailed' }), { timeout: 10_000, interval: 100 });
    await pause();
    expect(await prompts()).toHaveLength(3);

    expect(blocked.hits).toEqual([]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 120_000);
});
