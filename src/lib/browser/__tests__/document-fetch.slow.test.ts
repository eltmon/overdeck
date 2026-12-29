/**
 * HTTP sign-in against real Chromium (PAN-6038, WI-9, FR-7, NFR-3, checkpoint CP-B). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/document-fetch.slow.test.ts
 *
 * CP-B: `Fetch.authRequired` fires on the tab's own CDP session while ordinary pages still load
 * with Fetch enabled. A 401 page becomes an auth dialog naming the origin and realm; Cancel shows
 * the 401 body; correct credentials load the page; a REST navigate to the 401 page returns
 * within 2 s; the password appears in no viewer output, snapshot or stored row.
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
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ViewerOutput } from '../host-types.js';
import { make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { createSqliteTabStore } from '../tab-store.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const USER = 'ada';
const PASSWORD = 'hunter2-not-in-any-output';
const EXPECTED = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

describe('HTTP auth against real Chromium (PAN-6038, CP-B)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    return {
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => new ServerBrowserContexts(options),
      store: createSqliteTabStore(),
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6038-auth-slow-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    server = createServer((request, response) => {
      if (request.url === '/private') {
        if (request.headers.authorization === EXPECTED) {
          response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Private area</title><p>welcome</p>');
          return;
        }
        response
          .writeHead(401, { 'content-type': 'text/html', 'www-authenticate': 'Basic realm="staging"' })
          .end('<!doctype html><title>Denied</title><p>401 body</p>');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Home</title><p>home</p>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

  it('signs in through an auth dialog and keeps the password out of every output', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6038' }, url: `${base}/` }));
    const title = async () => {
      const snapshot = await Effect.runPromise(host.getTab(tab.tabId));
      return snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.title;
    };
    // An ordinary page still loads with Fetch enabled.
    await vi.waitFor(async () => expect(await title()).toBe('Home'), { timeout: 20_000, interval: 100 });

    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const outputs: ViewerOutput[] = [];
    const dialog = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs.filter((output): output is Extract<ViewerOutput, { type: 'control' }> => output.type === 'control').at(-1)?.dialog ?? null;
    };
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));

    // A REST navigate to the 401 page ends its wait when the prompt shows, well before 15 s.
    const started = performance.now();
    await Effect.runPromise(host.navigate(tab.tabId, `${base}/private`));
    expect(performance.now() - started).toBeLessThan(2_000);
    await vi.waitFor(async () => {
      expect(await dialog()).toMatchObject({
        type: 'auth',
        message: `${base} asks you to sign in. It says: staging`,
        origin: base,
      });
    }, { timeout: 5_000, interval: 50 });

    // Cancel shows the 401 body.
    await send({ type: 'dialog', accept: false, authChallengeId: (await dialog())!.authChallengeId });
    await vi.waitFor(async () => expect(await title()).toBe('Denied'), { timeout: 10_000, interval: 100 });

    // Correct credentials load the protected page.
    await send({ type: 'navigate', url: `${base}/private` });
    await vi.waitFor(async () => expect(await dialog()).toMatchObject({ type: 'auth' }), { timeout: 5_000, interval: 50 });
    await send({ type: 'dialog', accept: true, authChallengeId: (await dialog())!.authChallengeId, username: USER, password: PASSWORD });
    await vi.waitFor(async () => expect(await title()).toBe('Private area'), { timeout: 10_000, interval: 100 });

    // The restore list saves after 1 s of quiet; then nothing anywhere holds the password.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await dialog();
    const listed = await Effect.runPromise(host.listTabs({ includeHidden: true }));
    const rows = getOverdeckDatabase().prepare('SELECT * FROM browser_tabs').all();
    for (const surface of [outputs.filter((output) => output.type !== 'frame'), listed, rows]) {
      expect(JSON.stringify(surface)).not.toContain(PASSWORD);
    }
    expect(JSON.stringify(rows)).toContain('/private');

    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 90_000);
});
