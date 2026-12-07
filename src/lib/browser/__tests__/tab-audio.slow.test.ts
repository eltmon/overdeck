/**
 * Per-tab mute against real Chromium (PAN-6039, WI-10, D-13, checkpoint CP-M). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-audio.slow.test.ts
 *
 * CP-M: the `overdeck-chrome` isolated world sets `muted` on the page's media elements, and page
 * script reads it. Unmuting restores an element the page muted itself; a muted tab's next
 * document starts muted.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Exit, Layer, Scope } from 'effect';
import type { BrowserContext, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { memoryCertificates, memorySitePermissions } from './browser-host-fakes.js';

/** One second of a quiet 440 Hz tone, 8-bit mono WAV. */
function toneWav(): Buffer {
  const rate = 8000;
  const samples = Buffer.alloc(rate);
  for (let i = 0; i < rate; i++) samples[i] = 128 + Math.round(20 * Math.sin((2 * Math.PI * 440 * i) / rate));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

const PAGE =
  '<!doctype html><title>Media</title>' +
  '<audio id="a" src="/tone.wav" loop></audio><audio id="b" src="/tone.wav" loop muted></audio>';

describe('tab mute against real Chromium (PAN-6039, CP-M)', () => {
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
    home = mkdtempSync(join(tmpdir(), 'pan-6039-audio-slow-'));
    process.env.OVERDECK_HOME = home;
    const wav = toneWav();
    server = createServer((request, response) => {
      if (request.url === '/tone.wav') return void response.writeHead(200, { 'content-type': 'audio/wav' }).end(wav);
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

  it('mutes playing media from the isolated world, restores page-muted media, and keeps a reloaded page muted', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}/`, force: true }));
    await vi.waitFor(
      async () => expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', title: 'Media' }),
      { timeout: 20_000, interval: 100 },
    );
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const page = (): Page => contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(base))!;
    const read = () =>
      page().evaluate(() => {
        const [a, b] = [...document.querySelectorAll('audio')];
        return { a: { muted: a!.muted, playing: !a!.paused }, b: { muted: b!.muted } };
      });
    // Headless Chromium refuses autoplay without a gesture; Playwright's evaluate carries one.
    const play = () => page().evaluate(() => Promise.all([...document.querySelectorAll('audio')].map((element) => element.play())));
    await vi.waitFor(play, { timeout: 10_000, interval: 200 });
    await vi.waitFor(async () => expect((await read()).a.playing).toBe(true), { timeout: 10_000, interval: 100 });
    expect(await read()).toEqual({ a: { muted: false, playing: true }, b: { muted: true } });

    await Effect.runPromise(viewer.input({ type: 'adjust', muted: true }));
    await vi.waitFor(async () => expect(await read()).toEqual({ a: { muted: true, playing: true }, b: { muted: true } }), {
      timeout: 5_000,
      interval: 100,
    });
    expect((await Effect.runPromise(host.getTab(tab.tabId))).muted).toBe(true);

    await Effect.runPromise(viewer.input({ type: 'reload' }));
    await vi.waitFor(play, { timeout: 10_000, interval: 200 });
    await vi.waitFor(async () => expect((await read()).a).toEqual({ muted: true, playing: true }), { timeout: 10_000, interval: 100 });

    await Effect.runPromise(viewer.input({ type: 'adjust', muted: false }));
    await vi.waitFor(async () => expect(await read()).toEqual({ a: { muted: false, playing: true }, b: { muted: true } }), {
      timeout: 5_000,
      interval: 100,
    });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
