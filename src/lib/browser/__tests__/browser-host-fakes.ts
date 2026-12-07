/**
 * Test doubles for the browser host (PAN-6037): fake Playwright pages, contexts and CDP
 * sessions, an in-memory lock and an injected engine. Nothing here touches the real
 * ~/.overdeck/browser, the real profile lock or a real Chromium.
 */
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';

import { Effect, Layer } from 'effect';
import type { BrowserContext, Page } from 'playwright-core';
import { vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import type { BrowserEngineDeps } from '../engine.js';
import type { HostLockDeps } from '../host-lock.js';
import type { ExecutionHost } from '../partitions.js';
import {
  make,
  ServerBrowser,
  stopServerBrowser,
  type BrowserContextsOptions,
  type ServerBrowserDeps,
} from '../server-browser.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import type { SiteDisplayValue } from '../site-store.js';
import type { SitePermissionStore } from '../tab-guards.js';
import type { CertificateDeps } from '../certificate-trust.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

export class FakeRequest {
  constructor(
    private readonly target: string,
    private readonly frameRef: unknown,
    private readonly errorText = '',
    private readonly verb = 'GET',
  ) {}
  url() {
    return this.target;
  }
  method() {
    return this.verb;
  }
  isNavigationRequest() {
    return true;
  }
  resourceType() {
    return 'document';
  }
  frame() {
    return this.frameRef;
  }
  failure() {
    return { errorText: this.errorText };
  }
}

export class FakeCdp extends EventEmitter {
  history = { currentIndex: 0, entries: [{ url: 'about:blank' }] };
  /** What the Memory Saver protection probe reads from the page. */
  probe: { edited: boolean; audio: boolean; pdf: boolean } = { edited: false, audio: false, pdf: false };
  readonly sent: Array<{ method: string; params?: unknown }> = [];
  detached = false;
  /** Base64 JPEG `Page.captureScreenshot` returns; null makes it never answer. */
  screenshot: string | null = Buffer.from('still').toString('base64');
  /** When set and it returns a value, that value answers the send (a test scripts the page). */
  reply: ((method: string, params?: unknown) => unknown) | null = null;
  /** When set, a send waits for the promise it returns (a test holds a slow input). */
  hold: ((method: string, params?: unknown) => Promise<void> | undefined) | null = null;
  async send(method: string, params?: unknown): Promise<unknown> {
    this.sent.push({ method, params });
    await this.hold?.(method, params);
    const replied = this.reply?.(method, params);
    if (replied !== undefined) return replied;
    if (method === 'Page.captureScreenshot') return this.screenshot === null ? new Promise(() => {}) : { data: this.screenshot };
    if (method === 'Browser.getVersion') return { product: 'Chrome/153.0.8010.12', userAgent: 'HeadlessChrome/153.0.0.0' };
    if (method === 'Page.getNavigationHistory') return this.history;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate' && (params as { contextId?: number } | undefined)?.contextId === 7) {
      return { result: { value: this.probe } };
    }
    return {};
  }
  async detach() {
    this.detached = true;
  }
  /** The CDP methods sent so far, in order. */
  methods() {
    return this.sent.map((entry) => entry.method);
  }
  /** Simulates one screencast frame from Chromium. */
  frame(data: string, sessionId: number) {
    this.emit('Page.screencastFrame', { data: Buffer.from(data).toString('base64'), sessionId, metadata: {} });
  }
}

export class FakePage extends EventEmitter {
  readonly mainFrameRef = { main: true };
  currentUrl = 'about:blank';
  currentTitle = '';
  closed = false;
  /** A crashed renderer: reload and evaluate reject, as Playwright's do. */
  crashed = false;
  readonly gotos: string[] = [];
  readonly evaluated: unknown[] = [];
  constructor(readonly owningContext: FakeContext) {
    super();
  }
  url() {
    return this.currentUrl;
  }
  async title() {
    return this.currentTitle;
  }
  mainFrame() {
    return this.mainFrameRef;
  }
  context() {
    return this.owningContext as unknown as BrowserContext;
  }
  isClosed() {
    return this.closed;
  }
  setDefaultTimeout() {}
  setDefaultNavigationTimeout() {}
  viewport: { width: number; height: number } | null = null;
  viewportSize() {
    return this.viewport;
  }
  async setViewportSize(size: { width: number; height: number }) {
    this.viewport = size;
  }
  async goto(url: string) {
    this.gotos.push(url);
    return null;
  }
  async waitForLoadState() {}
  async reload() {
    if (this.crashed) throw new Error('page.reload: Page crashed');
    return null;
  }
  async goBack() {
    return null;
  }
  async goForward() {
    return null;
  }
  async evaluate(script: unknown, arg?: unknown) {
    if (this.crashed) throw new Error('page.evaluate: Target crashed');
    this.evaluated.push(arg ?? script);
    return script === '1' ? 1 : undefined;
  }
  /** Simulates a renderer crash. */
  crash() {
    this.crashed = true;
    this.emit('crash');
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
  /** Simulates a main-frame navigation that commits and loads. */
  load(url: string, title = '') {
    this.currentUrl = url;
    this.currentTitle = title;
    this.emit('request', new FakeRequest(url, this.mainFrameRef));
    this.emit('framenavigated', this.mainFrameRef);
    this.emit('load');
  }
  /** Simulates a main-frame navigation that fails. */
  fail(url: string, errorText: string) {
    const request = new FakeRequest(url, this.mainFrameRef, errorText);
    this.emit('request', request);
    this.emit('requestfailed', request);
  }
}

export class FakeContext extends EventEmitter {
  readonly pagesOpened: FakePage[] = [];
  /** Each page's first CDP session: the tab's own. */
  readonly cdps = new Map<FakePage, FakeCdp>();
  /** Every later session per page: the stream viewers' (PAN-6038). */
  readonly viewerCdps = new Map<FakePage, FakeCdp[]>();
  /** When set, newPage waits for it, so a test can overlap two operations on one tab. */
  gate: Promise<void> | null = null;
  async newPage() {
    if (this.gate) await this.gate;
    const page = new FakePage(this);
    this.pagesOpened.push(page);
    return page as unknown as Page;
  }
  async newCDPSession(page: Page) {
    const cdp = new FakeCdp();
    const fake = page as unknown as FakePage;
    if (this.cdps.has(fake)) this.viewerCdps.set(fake, [...(this.viewerCdps.get(fake) ?? []), cdp]);
    else this.cdps.set(fake, cdp);
    return cdp;
  }
  pages() {
    return this.pagesOpened.filter((page) => !page.closed) as unknown as Page[];
  }
  /** PAN-6044: grants applied to the context, in order (`clear` marks a clearPermissions). */
  readonly grants: Array<{ permissions: string[]; origin?: string } | 'clear'> = [];
  async clearPermissions() {
    this.grants.push('clear');
  }
  async grantPermissions(permissions: string[], options: { origin?: string } = {}) {
    this.grants.push({ permissions, ...(options.origin === undefined ? {} : { origin: options.origin }) });
  }
  /** PAN-6044: the context's cookies, for counts and clearing. */
  cookieJar: Array<{ name: string; domain: string }> = [];
  async cookies() {
    return [...this.cookieJar];
  }
  async clearCookies(options: { domain?: RegExp | string } = {}) {
    const { domain } = options;
    this.cookieJar =
      domain === undefined
        ? []
        : this.cookieJar.filter((cookie) => !(typeof domain === 'string' ? cookie.domain === domain : domain.test(cookie.domain)));
  }
  closed = false;
  /** When set, the context reports closed this many ms after its pages (real Playwright may). */
  closeGapMs = 0;
  /** Closes every page, then the context (PAN-6044 partition closes). */
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pagesOpened) await page.close();
    if (this.closeGapMs > 0) await new Promise((resolve) => setTimeout(resolve, this.closeGapMs));
    this.emit('close');
  }
}

export function fakeEngineDeps(config: NormalizedBrowserConfig, overrides: Partial<BrowserEngineDeps> = {}): BrowserEngineDeps {
  return {
    config,
    executablePath: () => '/test/chromium-1243/chrome-linux64/chrome',
    access: async () => {},
    platform: 'linux',
    arch: 'x64',
    libc: () => 'gnu',
    uid: 1000,
    cpuPressure: async () => ({ saturated: false }),
    memoryPressure: async () => ({ band: 'ok' }),
    readBrowsersJson: async () => JSON.stringify({ browsers: [{ name: 'chromium', browserVersion: '153.0.8010.12' }] }),
    execVersion: async () => '',
    diagnose: async () => undefined,
    ...overrides,
  };
}

export function memoryLockDeps(): HostLockDeps {
  const files = new Map<string, string>();
  return {
    lockPath: '/test/browser/host.lock',
    profilesDir: '/test/browser/profiles',
    pid: 4242,
    platform: 'linux',
    now: () => new Date(0),
    readLock: async (path) => {
      const text = files.get(path);
      if (text === undefined) throw new Error('ENOENT');
      return text;
    },
    writeLock: async (path, text) => void files.set(path, text),
    removeLock: async (path) => void files.delete(path),
    isAlive: () => false,
    listProcesses: async () => [],
    kill: () => {
      throw new Error('test lock must not signal');
    },
  };
}

/** PAN-6044: an in-memory site-permission store. */
export function memorySitePermissions(): SitePermissionStore & { readonly rows: Map<string, string> } {
  const rows = new Map<string, string>();
  const key = (profileId: string, origin: string, permission: string) => `${profileId}|${origin}|${permission}`;
  return {
    rows,
    listPermissions: async (profileId) =>
      [...rows.entries()]
        .filter(([entry]) => entry.startsWith(`${profileId}|`))
        .map(([entry, decision]) => {
          const [, origin, permission] = entry.split('|') as [string, string, string];
          return { origin, permission: permission as never, decision: decision as never, updatedAt: '2026-12-05T00:00:00.000Z' };
        }),
    getPermission: async (profileId, origin, permission) => (rows.get(key(profileId, origin, permission)) as never) ?? null,
    setPermission: async (profileId, origin, permission, decision) => void rows.set(key(profileId, origin, permission), decision),
  };
}

/** PAN-6044: certificate deps with an injectable probe (trusting is not available in P8). */
export function memoryCertificates(probe: CertificateDeps['probe'] = async () => null): CertificateDeps {
  return { probe };
}

export interface HostHarness {
  /** The default profile's context. */
  readonly context: FakeContext;
  /** PAN-6044: the open context of each other profile (a closed one is replaced on next use). */
  readonly contexts: Map<string, FakeContext>;
  /** How many times each profile's context was created. */
  readonly contextOpens: Map<string, number>;
  readonly deps: ServerBrowserDeps;
  readonly createContexts: ReturnType<typeof vi.fn>;
  readonly contextsOptions: () => BrowserContextsOptions | undefined;
  readonly warnings: string[];
  /** PAN-6039: the site display rows, keyed `<profileId> <site>`, unless the test supplies its own. */
  readonly displays: Map<string, SiteDisplayValue>;
  readonly run: <A, E>(effect: Effect.Effect<A, E, ServerBrowser>) => Promise<A>;
  readonly host: () => Promise<ServerBrowser['Service']>;
}

export function hostHarness(
  options: {
    readonly config?: Partial<NormalizedBrowserConfig>;
    readonly deps?: Partial<ServerBrowserDeps>;
    readonly engine?: Partial<BrowserEngineDeps>;
  } = {},
): HostHarness {
  const context = new FakeContext();
  const config: NormalizedBrowserConfig = { ...DEFAULT_NORMALIZED_BROWSER, ...options.config };
  const warnings: string[] = [];
  const displays = new Map<string, SiteDisplayValue>();
  let contextsOptions: BrowserContextsOptions | undefined;
  const contexts = new Map<string, FakeContext>();
  const contextOpens = new Map<string, number>();
  const createContexts = vi.fn((contextOptions: BrowserContextsOptions) => {
    contextsOptions = contextOptions;
    // PAN-6047: a linked partition is keyed `<profile>@<environment>`.
    const keyOf = (profileId: string, host?: ExecutionHost) => (host?.kind === 'linked' ? `${profileId}@${host.environmentId}` : profileId);
    const contextFor = async (profileId: string, host?: ExecutionHost) => {
      const key = keyOf(profileId, host);
      if (key === 'default') return context;
      let current = contexts.get(key);
      if (!current || current.closed) {
        current = new FakeContext();
        contexts.set(key, current);
        contextOpens.set(key, (contextOpens.get(key) ?? 0) + 1);
      }
      return current;
    };
    return {
      contextFor: async (profileId: string, _isolationKey?: string, host?: ExecutionHost) =>
        (await contextFor(profileId, host)) as unknown as BrowserContext,
      closeContext: async (profileId: string, host?: ExecutionHost) => {
        const key = keyOf(profileId, host);
        const current = key === 'default' ? context : contexts.get(key);
        if (!current || current.closed) return false;
        await current.close();
        contextOptions.onContextClose?.(current as unknown as BrowserContext);
        if (key === 'default') context.closed = false;
        return true;
      },
      scratchPage: async () => {
        throw new Error('scratchPage is not faked');
      },
      close: async () => {
        for (const page of context.pagesOpened) await page.close();
        for (const other of contexts.values()) {
          if (other.closed) continue;
          await other.close();
          contextOptions.onContextClose?.(other as unknown as BrowserContext);
        }
      },
    };
  });
  const deps: ServerBrowserDeps = {
    readConfig: () => config,
    engineDeps: (current) => fakeEngineDeps(current, options.engine),
    lockDeps: memoryLockDeps,
    profilesDir: () => '/test/browser/profiles',
    createContexts,
    store: EMPTY_TAB_STORE,
    conversationExists: (name) => name.startsWith('conv-'),
    sandboxBlocked: async () => false,
    hasFonts: async () => true,
    navigationPolicy: async () => ({ trustedOrigins: [], ports: [3011], blockedHosts: ['overdeck.localhost'], privateNetwork: 'loopback' }),
    now: Date.now,
    warn: (message) => void warnings.push(message),
    host: { platform: 'linux', arch: 'x64' },
    resolveProfile: async () => 'default',
    profileExists: async () => true,
    siteDisplay: async (profileId, site) => displays.get(`${profileId} ${site}`) ?? null,
    setSiteDisplay: async (profileId, site, value) => {
      if (value.zoomPercent === null && value.appearance === null) displays.delete(`${profileId} ${site}`);
      else displays.set(`${profileId} ${site}`, value);
    },
    sitePermissions: memorySitePermissions(),
    certificates: memoryCertificates(),
    ...options.deps,
  };
  // One host per harness; built lazily so a test can adjust deps first.
  let built: Promise<ServerBrowser['Service']> | null = null;
  const host = () =>
    (built ??= Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps)).pipe(Layer.provide(tabManagerLayer)))),
    ));
  const run = async <A, E>(effect: Effect.Effect<A, E, ServerBrowser>) => {
    const service = await host();
    return Effect.runPromise(effect.pipe(Effect.provideService(ServerBrowser, service)));
  };
  return { context, contexts, contextOpens, deps, createContexts, contextsOptions: () => contextsOptions, warnings, displays, run, host };
}

/** Lets queued promise callbacks (status reports) settle. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

export { stopServerBrowser };

/** PAN-6039: A Playwright Download whose save writes `bytes`, or waits for cancel when `hold` is set. */
export function fakeDownload(name: string, bytes = 'data', hold = false) {
  let cancel: () => void = () => undefined;
  let failure: string | null = null;
  return {
    suggestedFilename: () => name,
    url: () => `https://a.test/${name}`,
    saveAs: (path: string) =>
      hold
        ? new Promise<void>((_resolve, reject) => {
            cancel = () => {
              failure = 'canceled';
              reject(new Error('canceled'));
            };
          })
        : writeFile(path, bytes),
    failure: async () => failure,
    cancel: async () => cancel(),
  };
}
