/**
 * The browser host against real Chromium (PAN-6037, WI-17). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/server-browser.slow.test.ts
 *
 * It fails when the engine is missing. Profiles, the profile lock and overdeck.db live in a
 * temporary OVERDECK_HOME; the engine is Playwright's bundled Chromium with the sandbox on.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ServerTab } from '../host-types.js';
import { installDiscardProtectionTracking, probeDiscardProtection } from '../memory-saver.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { createSqliteTabStore } from '../tab-store.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const PAGES: Record<string, string> = {
  '/': '<!doctype html><title>Overdeck test page</title><p>hello</p>',
  '/opener': '<!doctype html><title>Opener</title><a id="out" target="_blank" href="/popup">out</a><script>addEventListener("load", () => document.getElementById("out").click())</script>',
  '/popup': '<!doctype html><title>Popup page</title><p>popped</p>',
  '/form': '<!doctype html><title>Form</title><input id="name"><script>document.getElementById("name").value = "prefilled"</script>',
  '/rich': '<!doctype html><title>Rich</title><div id="rich" contenteditable="true"></div>',
};

describe('ServerBrowser against real Chromium (PAN-6037)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;
  let closedPort: number;
  const contexts: BrowserContext[] = [];

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    return {
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      // The real pool; the test keeps its contexts to send CDP commands the host does not offer.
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
      store: createSqliteTabStore(),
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
      certificates: { findTrust: async () => null, insertTrust: async () => { throw new Error('unused'); }, probe: async () => null },
    };
  };

  const buildHost = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );

  const tabOf = async (host: ServerBrowser['Service'], tabId: string): Promise<BrowserTabSnapshot> =>
    Effect.runPromise(host.getTab(tabId));

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6037-browser-slow-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    server = createServer((request, response) => {
      const body = PAGES[request.url ?? '/'];
      response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body ?? 'not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    closedPort = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
  });

  afterAll(async () => {
    await stopServerBrowser();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('opens a local page, adopts its popup, recovers a crash, reports a refused port and restores the list', async () => {
    const host = await buildHost();
    const owner = { kind: 'issue', issueId: 'PAN-6037' } as const;

    // Open → Success with the page title.
    const opened = await Effect.runPromise(host.openTab({ owner, url: `${base}/`, force: true }));
    await vi.waitFor(async () => {
      expect((await tabOf(host, opened.tabId)).navStatus).toEqual({ _tag: 'Success', url: `${base}/`, title: 'Overdeck test page' });
    }, { timeout: 20_000, interval: 100 });

    // A target=_blank link → an adopted popup tab with openerTabId.
    const opener = await Effect.runPromise(host.openTab({ owner, url: `${base}/opener`, force: true }));
    await vi.waitFor(async () => {
      const listed = await Effect.runPromise(host.listTabs({ owner }));
      const popup = listed.tabs.find((tab) => tab.openerTabId === opener.tabId);
      expect(popup?.navStatus).toMatchObject({ _tag: 'Success', url: `${base}/popup`, title: 'Popup page' });
    }, { timeout: 20_000, interval: 100 });

    // Page.crash → the same tab reaches Success again on the same URL.
    const page = contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url() === `${base}/`)!;
    const cdp = await page.context().newCDPSession(page);
    void cdp.send('Page.crash').catch(() => undefined);
    await vi.waitFor(async () => {
      const crashed = await tabOf(host, opened.tabId);
      expect(crashed.lifecycle).toEqual({ _tag: 'Live' });
      expect(crashed.navStatus).toEqual({ _tag: 'Success', url: `${base}/`, title: 'Overdeck test page' });
      expect(page.isClosed()).toBe(true);
    }, { timeout: 30_000, interval: 100 });

    // A closed port → LoadFailed ERR_CONNECTION_REFUSED.
    await Effect.runPromise(host.navigate(opened.tabId, `http://127.0.0.1:${closedPort}/`));
    await vi.waitFor(async () => {
      expect((await tabOf(host, opened.tabId)).navStatus).toMatchObject({
        _tag: 'LoadFailed',
        description: 'ERR_CONNECTION_REFUSED',
        code: -102,
      });
    }, { timeout: 20_000, interval: 100 });

    // A new host restores the tab list as Unloaded{restored}.
    const before = (await Effect.runPromise(host.listTabs({ includeHidden: true }))).tabs.map((tab) => tab.tabId);
    await stopServerBrowser();
    const restored = await buildHost();
    const listed = (await Effect.runPromise(restored.listTabs({ includeHidden: true }))).tabs;
    expect(listed.map((tab) => tab.tabId).sort()).toEqual([...before].sort());
    for (const tab of listed) expect(tab.lifecycle).toEqual({ _tag: 'Unloaded', reason: 'restored' });
    expect(listed.find((tab) => tab.tabId === opener.tabId)?.navStatus).toMatchObject({ _tag: 'Success', url: `${base}/opener` });
  }, 120_000);

  it('tracks trusted input for discard protection, and ignores script-set values (D-15)', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ headless: true, channel: 'chromium', chromiumSandbox: false });
    try {
      const page = await browser.newPage();
      const cdp = await page.context().newCDPSession(page);
      await installDiscardProtectionTracking(cdp);
      const tab = { cdp, protections: new Map(), mainFramePost: false } as unknown as ServerTab;
      // Real navigations: setContent reuses the document (document.open drops its listeners).
      await page.goto(`${base}/form`);
      expect(await probeDiscardProtection(tab)).toBe('clean');
      await page.fill('#name', 'typed');
      expect(await probeDiscardProtection(tab)).toBe('edits');
      await page.goto(`${base}/rich`);
      expect(await probeDiscardProtection(tab)).toBe('clean');
      await page.click('#rich');
      await page.keyboard.type('note');
      expect(await probeDiscardProtection(tab)).toBe('edits');
    } finally {
      await browser.close();
    }
  }, 60_000);
});

