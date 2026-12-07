/**
 * PDFs against real Chromium (PAN-6039, WI-15, checkpoint CP-P). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/tab-pdf.slow.test.ts
 *
 * CP-P: a tab navigated to a PDF keeps the PDF's URL with a Success status, nothing is downloaded,
 * and Chromium's viewer paints into the stream: a frame of it is far from one colour, while a
 * blank page's frame is one colour. The snapshot's `pdf` stays null (tab-pdf.ts).
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Exit, Layer, Queue, Scope } from 'effect';
import type { BrowserContext } from 'playwright-core';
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

const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
    '3 0 obj<</Type/Page/MediaBox[0 0 200 200]/Parent 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
);

describe('PDFs against real Chromium (PAN-6039, CP-P)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;
  const contexts: BrowserContext[] = [];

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

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6039-pdf-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((request, response) => {
      if (request.url === '/doc.pdf') return void response.writeHead(200, { 'content-type': 'application/pdf' }).end(PDF);
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Blank</title>');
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

  it('shows a PDF inline in the stream, keeping its URL', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    /** The share of a JPEG frame's pixels that differ from its first pixel, measured by a page canvas. */
    const variedShare = (frame: Uint8Array) => {
      const page = contexts.flatMap((context) => context.pages()).find((candidate) => candidate.url().endsWith('/blank'))!;
      return page.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/jpeg;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        let varied = 0;
        for (let index = 0; index < data.length; index += 4) {
          const distance = Math.abs(data[index]! - data[0]!) + Math.abs(data[index + 1]! - data[1]!) + Math.abs(data[index + 2]! - data[2]!);
          if (distance > 24) varied += 1;
        }
        return varied / (data.length / 4);
      }, Buffer.from(frame).toString('base64'));
    };
    /** The frames a viewer gets from a tab at `path` within 3 s. */
    const framesOf = async (path: string, title: string) => {
      const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6039' }, url: `${base}${path}`, force: true }));
      await vi.waitFor(
        async () => expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success', url: `${base}${path}`, title }),
        { timeout: 20_000, interval: 100 },
      );
      const scope = await Effect.runPromise(Scope.make());
      const viewer = await Effect.runPromise(
        host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 640, maxHeight: 400, quality: 70 }).pipe(Scope.provide(scope)),
      );
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const outputs: ViewerOutput[] = await Effect.runPromise(Queue.clear(viewer.output));
      const frames = outputs.flatMap((output) => (output.type === 'frame' ? [output.data] : []));
      const snapshot = await Effect.runPromise(host.getTab(tab.tabId));
      await Effect.runPromise(Scope.close(scope, Exit.void));
      return { frames, snapshot };
    };
    const blank = await framesOf('/blank', 'Blank');
    const pdf = await framesOf('/doc.pdf', '');
    expect(blank.frames.length).toBeGreaterThan(0);
    expect(pdf.frames.length).toBeGreaterThan(0);
    expect(await variedShare(blank.frames.at(-1)!)).toBeLessThan(0.01);
    expect(await variedShare(pdf.frames.at(-1)!)).toBeGreaterThan(0.05);
    expect(pdf.snapshot.pdf ?? null).toBeNull();
    expect(existsSync(join(home, 'downloads')) ? readdirSync(join(home, 'downloads')) : []).toEqual([]);
    expect(contexts.length).toBeGreaterThan(0);
  }, 90_000);
});
