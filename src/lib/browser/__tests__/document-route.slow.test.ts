/**
 * CP-16A: the document route in the real host (PAN-6052, WI-B2, PRD §8). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/document-route.slow.test.ts
 *
 * A temp folder holds `site/index.html` (with `style.css`) and the fixture server stands for the
 * outside world. The host runs with P6's context blocks, P8's navigation gate and the PAC, as in
 * production. Asserted: the document and its CSS load; a script `location.href` to the fixture
 * sends it nothing and the tab is back on the document (`Success`, not loading) within 1 s;
 * `window.open` returns null; a viewer click on a link navigates. Recorded, not asserted: whether a
 * `<link rel=preconnect>` and an `RTCPeerConnection` STUN request reach the fixture (DNS prefetch
 * cannot be observed without a DNS server, so preconnect stands in for the prefetch family).
 * Agent-profile blocks are P6's route, which the document route falls back to unchanged.
 *
 * Result (2026-12-07, chromium-1243, playwright-core 1.63.0, through the real host):
 *
 * | Check                                              | Result                                         |
 * | -------------------------------------------------- | ---------------------------------------------- |
 * | Document and relative CSS load                     | yes (no fallback b needed)                     |
 * | Script `location.href` to the fixture              | fixture got no request; document stays         |
 * | Tab status after the blocked exit                  | stayed `Loading` → fallback (c): reportLoaded  |
 * | `window.open` under the CSP sandbox                | returns null; no popup request                 |
 * | Viewer click on a link to the fixture              | navigates                                      |
 * | Script hop to a same-origin `blob:` page, then out | fixture got no request: P3's external-app guard refuses the top-level blob: navigation; the route's origin check is a second layer |
 * | `<link rel=preconnect>` to the fixture (recorded)  | 0 TCP connections                              |
 * | `RTCPeerConnection` STUN to the fixture (recorded) | 0 UDP packets                                  |
 */
import { createSocket, type Socket } from 'node:dgram';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Layer, Scope } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { documentUrlOf, mintDocumentGrant } from '../documents/document-grants.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const BOX = 'position:absolute;left:20px;width:240px;height:30px;display:block';

const documentHtml = (outside: string, stunPort: number) =>
  '<!doctype html><title>Doc</title><link rel="stylesheet" href="style.css">' +
  `<link rel="preconnect" href="${outside}">` +
  `<a id="out" href="${outside}/clicked" style="${BOX};top:20px">out</a>` +
  `<button id="open" style="${BOX};top:70px">open</button>` +
  '<script>' +
  "const color = () => getComputedStyle(document.querySelector('a')).color;" +
  "addEventListener('load', () => { document.title = 'Doc ' + color(); });" +
  "document.getElementById('open').onclick = () => { document.title = 'open:' + (window.open('" + outside + "/popup') === null); location.hash = 'opened'; };" +
  `if (location.search === '?leave') setTimeout(() => { location.href = '${outside}/script'; }, 500);` +
  // PAN-6052 review: a same-origin blob: page of the document tries to leave from there.
  `if (location.search === '?blob') { const page = '<scr' + 'ipt>location.href = "${outside}/blob-leak";</scr' + 'ipt>'; location.href = URL.createObjectURL(new Blob([page], { type: 'text/html' })); }` +
  `if (location.search === '?stun') { try { const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${stunPort}' }] }); pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)); } catch {} }` +
  '</script>';

describe('document route in the real host (PAN-6052, CP-16A)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let stun: Socket;
  const hits: string[] = [];
  let connections = 0;
  let stunPackets = 0;
  let outside: string;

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
      navigationPolicy: async () => ({ trustedOrigins: [], ports: [], blockedHosts: [], privateNetwork: 'loopback' }),
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    });
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6052-doc-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((request, response) => {
      hits.push(`${request.method} ${request.url}`);
      response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Outside</title>outside');
    });
    server.on('connection', () => (connections += 1));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    outside = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stun = createSocket('udp4');
    stun.on('message', () => (stunPackets += 1));
    await new Promise<void>((resolve) => stun.bind(0, '127.0.0.1', resolve));
    mkdirSync(join(home, 'site'));
    writeFileSync(join(home, 'site', 'index.html'), documentHtml(outside, stun.address().port));
    writeFileSync(join(home, 'site', 'style.css'), 'a { color: rgb(1, 2, 3); }');
  });

  afterAll(async () => {
    await stopServerBrowser();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    stun.close();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('serves the document, blocks script exits and popups, and lets a viewer click leave', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const documentUrl = documentUrlOf(await mintDocumentGrant(join(home, 'site', 'index.html')));
    const owner = { kind: 'issue', issueId: 'PAN-6052' } as const;
    const snapshot = async (tabId: string) => Effect.runPromise(host.getTab(tabId));

    // The document and its CSS load.
    const tab = await Effect.runPromise(host.openTab({ owner, url: `${documentUrl}?leave`, force: true }));
    await vi.waitFor(async () => expect((await snapshot(tab.tabId)).navStatus).toMatchObject({ _tag: 'Success', title: 'Doc rgb(1, 2, 3)' }), {
      timeout: 20_000,
      interval: 100,
    });

    // The script exit at 500 ms never reaches the fixture; the tab is back on the document within 1 s.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await vi.waitFor(
      async () => {
        // The snapshot has no loading flag: `Success` (not `Loading`) is the tab no longer loading.
        expect((await snapshot(tab.tabId)).navStatus).toMatchObject({ _tag: 'Success', url: `${documentUrl}?leave` });
      },
      { timeout: 1_000, interval: 50 },
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hits.filter((hit) => hit.includes('/script'))).toEqual([]);

    // A viewer: window.open returns null; a click on the link leaves.
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const click = async (y: number) => {
      await send({ type: 'mouse', action: 'down', x: 100, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
      await send({ type: 'mouse', action: 'up', x: 100, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    };
    await click(85);
    await vi.waitFor(async () => expect((await snapshot(tab.tabId)).navStatus).toMatchObject({ title: 'open:true' }), { timeout: 5_000, interval: 100 });
    expect(hits.filter((hit) => hit.includes('/popup'))).toEqual([]);
    await click(35);
    await vi.waitFor(async () => expect((await snapshot(tab.tabId)).navStatus).toMatchObject({ _tag: 'Success', url: `${outside}/clicked` }), {
      timeout: 10_000,
      interval: 100,
    });
    expect(hits).toContain('GET /clicked');
    await Effect.runPromise(Scope.close(scope, Exit.void));

    // A blob: hop out of the document is blocked too: the fixture gets no request.
    // In the real host P3's external-app guard already refuses the page's top-level blob: navigation;
    // the document route's origin check is the second layer (document-route.test.ts proves it alone).
    await Effect.runPromise(host.openTab({ owner, url: `${documentUrl}?blob`, force: true }));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(hits.filter((hit) => hit.includes('/blob-leak'))).toEqual([]);

    // Recorded, not asserted: preconnect and STUN (PRD D-12 residual risks).
    const before = { connections, stunPackets };
    const probe = await Effect.runPromise(host.openTab({ owner, url: `${documentUrl}?stun`, force: true }));
    await vi.waitFor(async () => expect((await snapshot(probe.tabId)).navStatus).toMatchObject({ _tag: 'Success' }), { timeout: 20_000, interval: 100 });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    process.stderr.write(`[CP-16A] preconnect TCP connections: ${connections - before.connections}; STUN UDP packets: ${stunPackets - before.stunPackets}\n`);
  }, 120_000);
});
