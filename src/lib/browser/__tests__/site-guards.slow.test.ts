/**
 * The P8 site guards against real Chromium (PAN-6044, WI-10..WI-12, checkpoints CP-A..CP-C).
 * Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/site-guards.slow.test.ts
 *
 * It fails when the engine is missing. Profiles, the profile lock and overdeck.db live in a
 * temporary OVERDECK_HOME; the engine is Playwright's bundled Chromium with the sandbox on.
 * Two sites are served by one local server: 127.0.0.1:<port> and localhost:<port>.
 */
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { createCertificateProbe } from '../certificate-trust.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import type { SiteDisplayValue } from '../site-store.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

/** A page whose title reports what its first script saw. */
const REPORT = () =>
  `<!doctype html><head><script>document.title = JSON.stringify({ dark: matchMedia('(prefers-color-scheme: dark)').matches, brands: (navigator.userAgentData?.brands ?? []).map((b) => b.brand) })</script></head><body>report</body>`;

describe('P8 site guards against real Chromium (PAN-6044)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let port: number;
  let config: NormalizedBrowserConfig;
  const display = new Map<string, SiteDisplayValue>();
  const permissions = memorySitePermissions();
  const certificates = memoryCertificates(createCertificateProbe());
  let httpsServer: HttpsServer;
  let httpsPort: number;
  let leafFingerprint: string;
  let otherCertificate: { key: Buffer; cert: Buffer };
  const contexts: BrowserContext[] = [];
  let built: Promise<ServerBrowser['Service']> | null = null;
  const host = () => (built ??= buildHost());

  const deps = (): ServerBrowserDeps => ({
    readConfig: () => config,
    engineDeps: (current) => defaultEngineDeps(current),
    lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
    profilesDir: () => join(home, 'browser', 'profiles'),
    // The real pool; the test keeps its contexts to read pages the host does not expose.
    createContexts: (options) => {
      const pool = new ServerBrowserContexts(options);
      return {
        contextFor: async (profileId, isolationKey) => {
          const context = await pool.contextFor(profileId, isolationKey);
          if (!contexts.includes(context)) contexts.push(context);
          return context;
        },
        closeContext: (profileId) => pool.closeContext(profileId),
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
    siteDisplay: async (_profileId, site) => display.get(site) ?? null,
    sitePermissions: permissions,
    certificates,
  });

  const buildHost = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );

  const tabOf = async (host: ServerBrowser['Service'], tabId: string): Promise<BrowserTabSnapshot> =>
    Effect.runPromise(host.getTab(tabId));
  const reportOf = async (host: ServerBrowser['Service'], tabId: string) => {
    const status = (await tabOf(host, tabId)).navStatus;
    if (status._tag !== 'Success' || !status.title.startsWith('{')) return null;
    return { url: status.url, ...(JSON.parse(status.title) as { dark: boolean; brands: string[] }) };
  };
  /** What the tab's page reports now (after its first scripts). */
  const pageOf = async (tabId: string) => {
    const tab = await tabOf(await host(), tabId);
    const url = tab.navStatus._tag === 'Idle' ? '' : tab.navStatus.url;
    return contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url() === url)!;
  };
  const pendingRequest = async (tabId: string) => {
    let request: BrowserTabSnapshot['permissionRequest'];
    await vi.waitFor(async () => {
      request = (await tabOf(await host(), tabId)).permissionRequest;
      expect(request).toBeDefined();
    }, { timeout: 10_000, interval: 50 });
    return request!;
  };
  const darkNow = async (tabId: string) => {
    const tab = await tabOf(await host(), tabId);
    const url = tab.navStatus._tag === 'Idle' ? '' : tab.navStatus.url;
    const page = contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url() === url);
    return page?.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6044-site-guards-slow-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    server = createServer((request, response) => {
      const url = request.url ?? '/';
      if (url === '/redirect-1') return void response.writeHead(302, { location: '/redirect-2' }).end();
      if (url === '/redirect-2') return void response.writeHead(302, { location: `http://localhost:${port}/report` }).end();
      if (url === '/link') {
        return void response
          .writeHead(200, { 'content-type': 'text/html' })
          .end(`<!doctype html><title>link</title><a id="go" href="http://localhost:${port}/report">go</a><script>addEventListener('load', () => document.getElementById('go').click())</script>`);
      }
      if (url === '/report') return void response.writeHead(200, { 'content-type': 'text/html' }).end(REPORT());
      if (url === '/perm') {
        return void response
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<!doctype html><title>perm</title><iframe id="child" src="/frame"></iframe>');
      }
      if (url === '/frame') return void response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><p>frame</p>');
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Plain</title><p>plain</p>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;

    // A self-signed certificate made for this run only; no key is ever committed.
    const makeCertificate = (name: string) => {
      const keyPath = join(home, `${name}-key.pem`);
      const certPath = join(home, `${name}-cert.pem`);
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
        '-subj', '/CN=localhost/O=Overdeck Test CA', '-addext', 'subjectAltName=DNS:localhost',
      ], { stdio: 'ignore' });
      return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    };
    const { key, cert } = makeCertificate('tls');
    otherCertificate = makeCertificate('tls-other');
    leafFingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
    httpsServer = createHttpsServer({ key, cert }, (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Staging</title><p>secure</p>');
    });
    await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
    httpsPort = (httpsServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await stopServerBrowser();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    httpsServer.closeAllConnections();
    await new Promise((resolve) => httpsServer.close(resolve));
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('gate keeps navigation working (CP-A)', async () => {
    const browser = await host();
    const owner = { kind: 'issue', issueId: 'PAN-6044' } as const;
    display.set(`localhost:${port}`, { zoomPercent: null, appearance: 'dark' });
    display.set(`127.0.0.1:${port}`, { zoomPercent: null, appearance: 'light' });

    // (a) A Playwright goto through the gate resolves and the page loads; standard mode has no
    //     Google Chrome brand, and the stored appearance of the site applies.
    const plain = await Effect.runPromise(browser.openTab({ owner, url: `http://localhost:${port}/report`, force: true }));
    await vi.waitFor(async () => {
      const report = await reportOf(browser, plain.tabId);
      expect(report).not.toBeNull();
      expect(report!.brands).toContain('Chromium');
      expect(report!.brands).not.toContain('Google Chrome');
      expect(report!.dark).toBe(true);
    }, { timeout: 20_000, interval: 100 });

    // (b) A link click to another site: the site's appearance applies by commit. CP-A found that
    //     Chromium delivers Emulation sent during a navigation around the new document's first
    //     scripts, so a first-script read may still see the previous site's (light) value (it did
    //     in most runs); the page itself, CSS and later reads, gets the site's own (dark) value.
    const linked = await Effect.runPromise(browser.openTab({ owner, url: `http://127.0.0.1:${port}/link`, force: true }));
    await vi.waitFor(async () => {
      const report = await reportOf(browser, linked.tabId);
      expect(report?.url).toBe(`http://localhost:${port}/report`);
      expect(await darkNow(linked.tabId)).toBe(true);
    }, { timeout: 20_000, interval: 100 });

    // (c) A redirect chain across sites completes and ends in the destination site's display.
    const redirected = await Effect.runPromise(browser.openTab({ owner, url: `http://127.0.0.1:${port}/redirect-1`, force: true }));
    await vi.waitFor(async () => {
      const report = await reportOf(browser, redirected.tabId);
      expect(report?.url).toBe(`http://localhost:${port}/report`);
      expect(await darkNow(redirected.tabId)).toBe(true);
    }, { timeout: 20_000, interval: 100 });

    // Chrome-compatible mode adds the Google Chrome brand to tabs opened afterwards.
    config = { ...config, identity: 'chrome' };
    const chrome = await Effect.runPromise(browser.openTab({ owner, url: `http://localhost:${port}/report`, force: true }));
    await vi.waitFor(async () => {
      expect((await reportOf(browser, chrome.tabId))?.brands).toContain('Google Chrome');
    }, { timeout: 20_000, interval: 100 });
    config = { ...config, identity: 'standard' };
  }, 90_000);

  it('permission shim asks the host and applies the answer (CP-B)', async () => {
    const browser = await host();
    const owner = { kind: 'issue', issueId: 'PAN-6044' } as const;
    const opened = await Effect.runPromise(browser.openTab({ owner, url: `http://localhost:${port}/perm`, force: true }));
    await vi.waitFor(async () => {
      expect((await tabOf(browser, opened.tabId)).navStatus).toMatchObject({ _tag: 'Success', title: 'perm' });
    }, { timeout: 20_000, interval: 100 });
    const page = await pageOf(opened.tabId);

    // Allowed notifications resolve 'granted'.
    const allowed = page.evaluate(() => Notification.requestPermission());
    const request = await pendingRequest(opened.tabId);
    expect(request).toMatchObject({ origin: `http://localhost:${port}`, permission: 'notifications' });
    await Effect.runPromise(browser.answerPermission(opened.tabId, request.requestId, 'allow', false));
    expect(await allowed).toBe('granted');

    // A blocked request resolves 'denied' (no grant; headless answers natively).
    const blocked = page.evaluate(() => navigator.permissions.query({ name: 'geolocation' }).then(() =>
      new Promise((resolve) => navigator.geolocation.getCurrentPosition(() => resolve('granted'), (error) => resolve(`denied:${error.code}`)))));
    const geo = await pendingRequest(opened.tabId);
    expect(geo.permission).toBe('geolocation');
    await Effect.runPromise(browser.answerPermission(opened.tabId, geo.requestId, 'block', false));
    expect(await blocked).toBe('denied:1');

    // The shim also runs in a same-origin iframe.
    const frame = page.frames().find((candidate) => candidate.url().endsWith('/frame'))!;
    const fromFrame = frame.evaluate(() => navigator.clipboard.readText().then(() => 'read', (error: Error) => error.name));
    const clipboard = await pendingRequest(opened.tabId);
    expect(clipboard).toMatchObject({ origin: `http://localhost:${port}`, permission: 'clipboard-read' });
    await Effect.runPromise(browser.answerPermission(opened.tabId, clipboard.requestId, 'dismiss', false));
    await fromFrame;

    // Screen capture always rejects with NotAllowedError.
    expect(await page.evaluate(() => navigator.mediaDevices.getDisplayMedia().then(() => 'ok', (error: Error) => error.name))).toBe(
      'NotAllowedError',
    );
  }, 90_000);

  it('certificate failures are recorded, trusted per profile and forgotten with a restart (CP-C)', async () => {
    const browser = await host();
    const owner = { kind: 'issue', issueId: 'PAN-6044' } as const;
    const url = `https://localhost:${httpsPort}/`;

    // The first load fails with the certificate error and the probe's fingerprint.
    const opened = await Effect.runPromise(browser.openTab({ owner, profileId: 'p-cert', url, force: true }));
    await vi.waitFor(async () => {
      const snapshot = await tabOf(browser, opened.tabId);
      expect(snapshot.navStatus).toMatchObject({ _tag: 'LoadFailed', description: 'net::ERR_CERT_AUTHORITY_INVALID' });
      expect(snapshot.certificateError).toMatchObject({ trustable: true, fingerprint256: leafFingerprint, origin: url.slice(0, -1) });
    }, { timeout: 20_000, interval: 100 });

    // After trust the page loads: Chromium relaunches the partition with the trusted key.
    const failure = (await tabOf(browser, opened.tabId)).certificateError!;
    await Effect.runPromise(browser.trustCertificate(opened.tabId, { origin: failure.origin, fingerprint256: failure.fingerprint256! }));
    await vi.waitFor(async () => {
      const snapshot = await tabOf(browser, opened.tabId);
      expect(snapshot.navStatus).toMatchObject({ _tag: 'Success', title: 'Staging' });
      expect(snapshot.certificateError).toBeUndefined();
    }, { timeout: 20_000, interval: 100 });
    expect(certificates.records).toEqual([expect.objectContaining({ fingerprint256: leafFingerprint, spki256: failure.spki256 })]);

    // Security review: Chromium itself checks the key, on the certificate it receives. The same
    // trusted origin serving another certificate fails, whatever a probe would have seen.
    httpsServer.setSecureContext(otherCertificate);
    httpsServer.closeAllConnections();
    await Effect.runPromise(browser.reload(opened.tabId));
    await vi.waitFor(async () => {
      const snapshot = await tabOf(browser, opened.tabId);
      expect(snapshot.navStatus).toMatchObject({ _tag: 'LoadFailed', description: 'net::ERR_CERT_AUTHORITY_INVALID' });
    }, { timeout: 20_000, interval: 100 });
    httpsServer.setSecureContext({ key: readFileSync(join(home, 'tls-key.pem')), cert: readFileSync(join(home, 'tls-cert.pem')) });
    httpsServer.closeAllConnections();
    await Effect.runPromise(browser.reload(opened.tabId));
    await vi.waitFor(async () => {
      expect((await tabOf(browser, opened.tabId)).navStatus).toMatchObject({ _tag: 'Success', title: 'Staging' });
    }, { timeout: 20_000, interval: 100 });

    // Forget (delete the record, restart the partition): the next load fails again.
    certificates.records.length = 0;
    expect(await Effect.runPromise(browser.restartPartition('p-cert'))).toBe(1);
    await Effect.runPromise(browser.loadTab(opened.tabId, { force: true }));
    await vi.waitFor(async () => {
      const snapshot = await tabOf(browser, opened.tabId);
      expect(snapshot.navStatus).toMatchObject({ _tag: 'LoadFailed', description: 'net::ERR_CERT_AUTHORITY_INVALID' });
    }, { timeout: 20_000, interval: 100 });
  }, 90_000);
});
