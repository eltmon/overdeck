/**
 * Browser extensions against real Chromium (PAN-6048 WI-24, the CP-6 pins). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/extensions.slow.test.ts
 *
 * One real host (`make`) over a temporary OVERDECK_HOME, with the fixture extension in
 * `fixtures/extensions/probe-extension/` installed through the service (`preview { folder }`, then
 * `install`). The tests run in order and share the host:
 *
 * - the runtime loads it when the Default partition opens, and its content script runs;
 * - AC-6: a `chrome.storage.local` value survives turning it off and on through the manager (D-3);
 * - D-12: two tabs on one URL map to two `chrome.tabs` ids, each confirmed by its page's marker;
 * - CP-12A: `extensionAction` opens the popup through the tab's page session (D-14), a frame
 *   arrives, and a click and typing reach the popup's DOM (mirrored into storage); the root-session
 *   rule: every `Target.attachToTarget` the client sends goes through a page session;
 * - D-15: `extensionSidePanel { open: true }` docks the side panel, with a frame, and the page's
 *   viewport does not change;
 * - §5.12: a right-click offers the fixture's context-menu item, and `extensionMenuAction` runs it
 *   on that tab (the content script marks the page);
 * - D-18 (Linux): a native-messaging echo host under XDG_CONFIG_HOME answers through the partition;
 * - CP-12F: the options page opened through the real host reaches `Success` with its URL;
 * - CP-12D: a second host start fires `onStartup`, not `onInstalled` (D-9).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { BrowserExtensionInstallPreview } from '@overdeck/contracts';
import { Effect, Exit, Layer, Queue, Scope } from 'effect';
import type { BrowserContext, CDPSession, Page, Worker } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import { extensionIdFromManifestKey } from '../extensions/prepare.js';
import { defaultBrowserExtensionsDeps, makeBrowserExtensions, unpackedManifestKey, type BrowserExtensionsImpl } from '../extensions/service.js';
import { findSurface, type ExtensionSurface } from '../extensions/surfaces.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ViewerOutput } from '../host-types.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import type { BrowserViewer } from '../viewer.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

const FIXTURE = resolve(import.meta.dirname, 'fixtures/extensions/probe-extension');
const EXTENSION_ID = extensionIdFromManifestKey(unpackedManifestKey(FIXTURE));
const ECHO_HOST = 'com.overdeck.probe_echo';
const OWNER = { kind: 'issue', issueId: 'PAN-6048' } as const;
const WAIT = { timeout: 20_000, interval: 100 } as const;

type Host = ServerBrowser['Service'];
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe('browser extensions against real Chromium (PAN-6048)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  const originalXdg = process.env.XDG_CONFIG_HOME;
  let home: string;
  let server: Server;
  let base: string;
  let contexts: BrowserContext[] = [];
  let host: Host;
  let extensions: BrowserExtensionsImpl;

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true, downloadsDir: join(home, 'downloads') };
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

  const startHost = async () => {
    contexts = [];
    host = await run(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    extensions = makeBrowserExtensions(
      defaultBrowserExtensionsDeps(host, {} as never, {
        profileExists: async () => true,
        updater: () => ({ held: () => null, applyHeld: async () => undefined, checkNow: async () => ({ checked: 0, held: 0, updated: 0 }) }),
        warn: () => undefined,
      }),
    );
  };

  /** Opens a tab on `path` and waits for it to load. */
  const openTab = async (path: string) => {
    const tab = await run(host.openTab({ owner: OWNER, url: `${base}${path}` }));
    await vi.waitFor(async () => expect((await run(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', url: `${base}${path}` }), WAIT);
    return tab;
  };

  const pagesOn = (path: string): Page[] => contexts.flatMap((context) => context.pages()).filter((page) => page.url() === `${base}${path}`);

  const runtime = async () => {
    const found = await run(host.extensionRuntime('default'));
    if (found === null) throw new Error('The Default partition has no extension runtime.');
    return found;
  };

  /** The fixture's live service worker. */
  const fixtureWorker = async (): Promise<Worker> => {
    let worker: Worker | undefined;
    await vi.waitFor(async () => {
      worker = contexts.flatMap((context) => context.serviceWorkers()).filter((candidate) => candidate.url().startsWith(`chrome-extension://${EXTENSION_ID}/`)).at(-1);
      expect(await worker?.evaluate(() => typeof chrome.storage?.local)).toBe('object');
    }, WAIT);
    return worker!;
  };

  const storage = async (key: string): Promise<unknown> => (await fixtureWorker()).evaluate(async (name) => (await chrome.storage.local.get(name))[name] ?? null, key);

  /** A viewer that controls the tab, and the outputs it has received. */
  const controllingViewer = async (tabId: string) => {
    const scope = await run(Scope.make());
    const viewer: BrowserViewer = await run(host.attachViewer({ tabId, canOperate: true, maxWidth: 800, maxHeight: 600, quality: 70 }).pipe(Scope.provide(scope)));
    const outputs: ViewerOutput[] = [];
    const drain = async () => {
      for (const output of await run(Queue.clear(viewer.output))) {
        if (output.type === 'frame') await run(output.ack);
        outputs.push(output);
      }
    };
    await run(viewer.input({ type: 'takeControl' }));
    await vi.waitFor(async () => {
      await drain();
      expect(outputs.some((output) => output.type === 'control' && output.controller === 'you')).toBe(true);
    }, WAIT);
    return { viewer, outputs, drain, close: () => run(Scope.close(scope, Exit.void)) };
  };

  /** Waits for `extensionSurface` of `kind` and returns the live surface with its frames. */
  const surfaceOf = async (viewer: Awaited<ReturnType<typeof controllingViewer>>, kind: 'popup' | 'sidePanel') => {
    let surface: ExtensionSurface | null = null;
    await vi.waitFor(async () => {
      await viewer.drain();
      const opened = viewer.outputs.find((output) => output.type === 'extensionSurface' && 'kind' in output && output.kind === kind);
      surface = opened && 'surfaceId' in opened ? findSurface(opened.surfaceId) : null;
      expect(surface).not.toBeNull();
    }, WAIT);
    const live = surface as unknown as ExtensionSurface;
    const frames: Buffer[] = [];
    const unsubscribe = live.subscribe({
      frame: (jpeg) => {
        frames.push(jpeg);
        live.ackFrame();
      },
      size: () => undefined,
      closed: () => undefined,
    });
    return { surface: live, frames, unsubscribe };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6048-extensions-slow-'));
    process.env.OVERDECK_HOME = home;
    // D-18: the echo host lives under this XDG_CONFIG_HOME, never the operator's ~/.config.
    process.env.XDG_CONFIG_HOME = join(home, 'xdg');
    const hostScript = join(home, 'echo-host.js');
    writeFileSync(
      hostScript,
      `#!${process.execPath}\n` +
        `let buffer = Buffer.alloc(0);\n` +
        `process.stdin.on('data', (chunk) => {\n` +
        `  buffer = Buffer.concat([buffer, chunk]);\n` +
        `  if (buffer.length < 4) return;\n` +
        `  const length = buffer.readUInt32LE(0);\n` +
        `  if (buffer.length < 4 + length) return;\n` +
        `  const message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'));\n` +
        `  const reply = Buffer.from(JSON.stringify({ pong: message.ping }));\n` +
        `  const header = Buffer.alloc(4);\n` +
        `  header.writeUInt32LE(reply.length, 0);\n` +
        `  process.stdout.write(Buffer.concat([header, reply]), () => process.exit(0));\n` +
        `});\n`,
    );
    chmodSync(hostScript, 0o755);
    const hostsDir = join(home, 'xdg', 'chromium', 'NativeMessagingHosts');
    mkdirSync(hostsDir, { recursive: true });
    writeFileSync(
      join(hostsDir, `${ECHO_HOST}.json`),
      JSON.stringify({ name: ECHO_HOST, description: 'PAN-6048 echo', path: hostScript, type: 'stdio', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
    );
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Probe ${request.url}</title><p>page</p>`);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await startHost();
  });

  afterAll(async () => {
    await extensions?.dispose();
    await stopServerBrowser();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    rmSync(home, { recursive: true, force: true });
  });

  it('installs the folder, loads it when the partition opens, and runs its content script', async () => {
    const preview: BrowserExtensionInstallPreview = await extensions.preview({ folder: FIXTURE });
    expect(preview.id).toBe(EXTENSION_ID);
    await extensions.install(preview.previewId, 'default');
    await openTab('/one');
    const partition = await runtime();
    expect(partition.status()).toMatchObject({ state: 'loaded' });
    expect(partition.extensions()).toContainEqual(expect.objectContaining({ extensionId: EXTENSION_ID }));
    // P11-B pin: the installed playwright-core still offers a browser-level CDP session.
    expect(typeof partition.context.browser()?.newBrowserCDPSession).toBe('function');
    await vi.waitFor(async () => expect(await pagesOn('/one')[0]?.evaluate(() => document.documentElement.dataset.probeTab)).toMatch(/^\d+$/), WAIT);
    await vi.waitFor(async () => expect(await storage('installed_install')).toBe(1), WAIT);
  }, 90_000);

  it('keeps chrome.storage.local across turning it off and on through the manager (AC-6)', async () => {
    await (await fixtureWorker()).evaluate(() => chrome.storage.local.set({ kept: 'yes' }));
    await extensions.setProfileState(EXTENSION_ID, 'default', { enabled: false });
    await vi.waitFor(
      () => expect(contexts.flatMap((context) => context.serviceWorkers()).filter((worker) => worker.url().startsWith(`chrome-extension://${EXTENSION_ID}/`))).toHaveLength(0),
      WAIT,
    );
    await extensions.setProfileState(EXTENSION_ID, 'default', { enabled: true });
    await vi.waitFor(async () => expect(await storage('kept')).toBe('yes'), WAIT);
  }, 90_000);

  it('maps two tabs on one URL to two chrome.tabs ids, each its page marker (D-12)', async () => {
    await openTab('/twin');
    await openTab('/twin');
    const partition = await runtime();
    const pages = pagesOn('/twin');
    expect(pages).toHaveLength(2);
    const ids: number[] = [];
    for (const [index, page] of pages.entries()) {
      await vi.waitFor(async () => expect(await page.evaluate(() => document.documentElement.dataset.probeTab)).toMatch(/^\d+$/), WAIT);
      const cdp: CDPSession = await page.context().newCDPSession(page);
      const identity = await partition.tabIdentity.resolve({ tabId: `twin-${index}`, pageGeneration: 1, cdp: { send: (method) => cdp.send(method) } });
      await cdp.detach();
      expect(String(identity.extensionTabId)).toBe(await page.evaluate(() => document.documentElement.dataset.probeTab));
      ids.push(identity.extensionTabId);
    }
    expect(new Set(ids).size).toBe(2);
  }, 90_000);

  it('opens the popup through the page session, streams it, and takes a click and typing (CP-12A)', async () => {
    const tab = await openTab('/popup');
    const page = pagesOn('/popup')[0]!;
    // The root-session rule (D-14): record which client sessions send Target.attachToTarget.
    const probe = await page.context().newCDPSession(page);
    const sessionPrototype = Object.getPrototypeOf(probe) as { send: (...args: unknown[]) => Promise<unknown> };
    await probe.detach();
    // Every session the client makes for a page; surfaces attach through these (D-14).
    const contextPrototype = Object.getPrototypeOf(page.context()) as { newCDPSession: (...args: unknown[]) => Promise<CDPSession> };
    const originalNewSession = contextPrototype.newCDPSession;
    const pageSessions = new Set<unknown>();
    contextPrototype.newCDPSession = async function (this: BrowserContext, ...args: unknown[]) {
      const session = await Reflect.apply(originalNewSession, this, args);
      pageSessions.add(session);
      return session;
    };
    const sends = vi.spyOn(sessionPrototype, 'send');
    try {
      const viewer = await controllingViewer(tab.tabId);
      await run(viewer.viewer.input({ type: 'extensionAction', extensionId: EXTENSION_ID }));
      const popup = await surfaceOf(viewer, 'popup');
      await vi.waitFor(() => expect(popup.frames.length).toBeGreaterThan(0), WAIT);
      const press = async (x: number, y: number) => {
        await popup.surface.input({ type: 'mouse', action: 'down', x, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
        await popup.surface.input({ type: 'mouse', action: 'up', x, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
      };
      // popup.html: the counter button spans y 8..48 and the input y 56..96, both x 10..190.
      await press(100, 28);
      await vi.waitFor(async () => expect(await storage('popupCount')).toBe('1'), WAIT);
      await press(100, 76);
      await popup.surface.input({ type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0 });
      await popup.surface.input({ type: 'key', action: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 });
      await vi.waitFor(async () => expect(await storage('popupText')).toBe('a'), WAIT);
      popup.unsubscribe();
      await popup.surface.close('dismissed');
      await viewer.close();
      const attaches = sends.mock.calls.flatMap((call, index) => (call[0] === 'Target.attachToTarget' ? [sends.mock.contexts[index]] : []));
      for (const session of attaches) expect(pageSessions.has(session)).toBe(true);
    } finally {
      sends.mockRestore();
      contextPrototype.newCDPSession = originalNewSession;
    }
  }, 90_000);

  it('docks the side panel with a frame (D-15)', async () => {
    const tab = await openTab('/side');
    const page = pagesOn('/side')[0]!;
    const size = () => page.evaluate(() => `${innerWidth}x${innerHeight}`);
    const viewer = await controllingViewer(tab.tabId);
    const before = await size();
    await run(viewer.viewer.input({ type: 'extensionSidePanel', extensionId: EXTENSION_ID, open: true }));
    const panel = await surfaceOf(viewer, 'sidePanel');
    await vi.waitFor(() => expect(panel.frames.length).toBeGreaterThan(0), WAIT);
    // The panel is its own target: Chromium's side panel never takes width from the page.
    expect(await size()).toBe(before);
    panel.unsubscribe();
    await run(viewer.viewer.input({ type: 'extensionSidePanel', extensionId: EXTENSION_ID, open: false }));
    expect(await size()).toBe(before);
    await viewer.close();
  }, 90_000);

  it('runs a context-menu item from the page menu on its tab (§5.12)', async () => {
    const tab = await openTab('/menu');
    const page = pagesOn('/menu')[0]!;
    await vi.waitFor(async () => expect(await page.evaluate(() => document.documentElement.dataset.probeTab)).toMatch(/^\d+$/), WAIT);
    const viewer = await controllingViewer(tab.tabId);
    const press = (action: 'down' | 'up') =>
      run(viewer.viewer.input({ type: 'mouse', action, x: 60, y: 60, button: 'right', buttons: action === 'down' ? 2 : 0, clickCount: 1, modifiers: 0 }));
    await press('down');
    await press('up');
    let menu: Extract<ViewerOutput, { type: 'contextMenu' }> | undefined;
    await vi.waitFor(async () => {
      await viewer.drain();
      menu = viewer.outputs.findLast((output): output is Extract<ViewerOutput, { type: 'contextMenu' }> => output.type === 'contextMenu');
      expect(menu?.extensionItems).toContainEqual(expect.objectContaining({ extensionId: EXTENSION_ID, itemId: 'probe-item', title: 'Probe item' }));
    }, WAIT);
    await run(viewer.viewer.input({ type: 'extensionMenuAction', menuId: menu!.id, extensionId: EXTENSION_ID, itemId: 'probe-item' }));
    await vi.waitFor(async () => expect(await page.evaluate(() => document.documentElement.dataset.probeMenu)).toBe('clicked'), WAIT);
    await viewer.close();
  }, 90_000);

  it('reaches a native-messaging host linked into the partition (D-18)', async () => {
    const worker = await fixtureWorker();
    const answer = await worker.evaluate(
      (name) => chrome.runtime.sendNativeMessage(name, { ping: 7 }).then((reply: unknown) => ({ reply }), (error: unknown) => ({ error: String(error) })),
      ECHO_HOST,
    );
    // CP-12B/CP-12C: only Linux links hosts into the partition; elsewhere the fallbacks apply.
    if (process.platform === 'linux') expect(answer).toEqual({ reply: { pong: 7 } });
    else expect(answer).toHaveProperty('error');
  }, 90_000);

  it('opens the options page through the real host with a Success status (CP-12F)', async () => {
    const snapshot = await run(host.openExtensionPage({ owner: OWNER, profileId: 'default', extensionId: EXTENSION_ID, page: 'options.html' }));
    await vi.waitFor(
      async () => expect((await run(host.getTab(snapshot.tabId))).navStatus).toMatchObject({ _tag: 'Success', url: `chrome-extension://${EXTENSION_ID}/options.html` }),
      WAIT,
    );
  }, 90_000);

  it('fires onStartup, not onInstalled, when the partition opens again (CP-12D, D-9)', async () => {
    const startups = Number((await storage('startup')) ?? 0);
    await stopServerBrowser();
    await startHost();
    await openTab('/again');
    await vi.waitFor(async () => expect(await storage('startup')).toBe(startups + 1), WAIT);
    expect(await storage('installed_install')).toBe(1);
    expect(await storage('installed_update')).toBeNull();
  }, 120_000);
});
