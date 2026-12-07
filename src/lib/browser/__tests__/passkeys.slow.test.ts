/**
 * The passkey watch against real Chromium (PAN-6046, PRD WI-26, CP-10.1). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/passkeys.slow.test.ts
 *
 * The page is served on `localhost` (a secure context and a valid relying-party id). With no
 * authenticator, headless Chromium leaves a `navigator.credentials.get` pending, which the watch
 * reports; Cancel rejects it with NotAllowedError. A CDP virtual authenticator then lets a
 * `create` resolve and the published request clears. On Linux the capability patch makes
 * `isConditionalMediationAvailable()` resolve false. A physical FIDO key cannot be driven here
 * (CP-10.1): see docs/BROWSER-ARCHITECTURE.md "CP-5 result".
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Layer, Queue, Scope } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ServerTab, ViewerOutput } from '../host-types.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { passkeyRequestOf } from '../tab-passkeys.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

import { startPan6046Fixture } from '../../../../tests/fixtures/browser/pan-6046-uat-server.mjs';

describe('passkey watch against real Chromium (PAN-6046, WI-26)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let site: { base: string; close: () => Promise<void> };
  let base: string;

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    const { passwords: _none, ...rest } = defaultServerBrowserDeps({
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
    // No password port: this check never touches a key store.
    return rest;
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6046-passkeys-slow-'));
    process.env.OVERDECK_HOME = home;
    site = await startPan6046Fixture();
    base = site.base.replace('127.0.0.1', 'localhost');
  });

  afterAll(async () => {
    await stopServerBrowser();
    await site.close();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('publishes a pending request, cancels it with NotAllowedError, and clears once an authenticator answers', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6046' }, url: `${base}/passkey`, force: true }));
    await vi.waitFor(async () => expect((await Effect.runPromise(host.getTab(tab.tabId))).navStatus).toMatchObject({ _tag: 'Success' }), {
      timeout: 20_000,
      interval: 100,
    });
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, person: true }).pipe(Scope.provide(scope)),
    );
    const outputs: ViewerOutput[] = [];
    const passkeys = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs.filter((output): output is Extract<ViewerOutput, { type: 'passkeyRequest' }> => output.type === 'passkeyRequest');
    };
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const inPage = <A>(work: (live: ServerTab) => Promise<A>) => Effect.runPromise(host.withLiveTab(tab.tabId, work));
    const result = () => inPage((live) => live.page.evaluate(() => document.getElementById('result')?.textContent ?? ''));

    // Linux and macOS: the capability patch hides conditional mediation (FR-13).
    if (process.platform !== 'win32') {
      expect(await inPage((live) => live.page.evaluate(() => PublicKeyCredential.isConditionalMediationAvailable()))).toBe(false);
    }

    // No authenticator: the get stays pending and every viewer hears about it.
    await send({ type: 'mouse', action: 'down', x: 200, y: 60, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
    await send({ type: 'mouse', action: 'up', x: 200, y: 60, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    await vi.waitFor(async () => expect((await passkeys()).at(-1)?.request).toMatchObject({ origin: base, held: false }), {
      timeout: 10_000,
      interval: 100,
    });
    expect(await result()).toBe('waiting');
    const request = (await passkeys()).at(-1)!.request!;

    // Cancel: the page's promise rejects with NotAllowedError and the request clears.
    await send({ type: 'passkeyCancel', requestId: request.requestId });
    await vi.waitFor(async () => expect(await result()).toBe('NotAllowedError'), { timeout: 10_000, interval: 100 });
    await vi.waitFor(async () => expect((await passkeys()).at(-1)?.request).toBeNull(), { timeout: 10_000, interval: 100 });

    // A virtual authenticator answers a create; nothing stays published.
    await inPage(async (live) => {
      await live.cdp.send('WebAuthn.enable', { enableUI: false });
      await live.cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: { protocol: 'ctap2', transport: 'usb', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
      });
    });
    const created = await inPage((live) =>
      live.page.evaluate(async () => {
        const credential = await navigator.credentials.create({
          publicKey: {
            challenge: new Uint8Array(32),
            rp: { name: 'Overdeck check', id: 'localhost' },
            user: { id: new Uint8Array(16), name: 'ada', displayName: 'Ada' },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            timeout: 20_000,
          },
        });
        return credential?.type ?? null;
      }),
    );
    expect(created).toBe('public-key');
    await vi.waitFor(async () => expect(await inPage(async (live) => passkeyRequestOf(live))).toBeNull(), { timeout: 5_000, interval: 100 });

    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 120_000);
});
