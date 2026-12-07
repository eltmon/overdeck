/**
 * Favicon capture against real Chromium (PAN-6039, WI-13, FR-13). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-favicon.slow.test.ts
 *
 * An SVG icon is fetched through the tab's context and drawn to a 32×32 PNG data URL in the
 * isolated world; the snapshot carries it and the store keeps it for the origin.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BROWSER_FAVICON_MAX_DATA_URL } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import type { FaviconStore } from '../favicon-store.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#2b6cb0"/></svg>';
const PAGE = '<!doctype html><title>Icon</title><link rel="icon" href="/icon.svg"><p>icon</p>';

const stored = new Map<string, string>();
const favicons: FaviconStore = {
  get: async (origin) => stored.get(origin) ?? null,
  getMany: async () => new Map(),
  set: async (origin, dataUrl) => void stored.set(origin, dataUrl),
};

describe('favicon capture against real Chromium (PAN-6039, WI-13)', () => {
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
      favicons,
      sitePermissions: memorySitePermissions(),
      certificates: memoryCertificates(),
    };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6039-favicon-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((request, response) => {
      if (request.url === '/icon.svg') return void response.writeHead(200, { 'content-type': 'image/svg+xml' }).end(SVG);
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

  it('turns an SVG icon into a small PNG data URL', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}/`, force: true }));
    await vi.waitFor(
      async () => {
        const favicon = (await Effect.runPromise(host.getTab(tab.tabId))).favicon;
        expect(favicon).toMatch(/^data:image\/png;base64,/);
      },
      { timeout: 20_000, interval: 200 },
    );
    const favicon = (await Effect.runPromise(host.getTab(tab.tabId))).favicon!;
    expect(favicon.length).toBeLessThanOrEqual(BROWSER_FAVICON_MAX_DATA_URL);
    expect(stored.get(base)).toBe(favicon);
    expect(contexts.length).toBeGreaterThan(0);
  }, 90_000);
});
