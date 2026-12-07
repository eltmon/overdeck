/**
 * Saved passwords against real Chromium (PAN-6046, PRD WI-25). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/passwords.slow.test.ts
 *
 * The real host, a person viewer driving the tab through stream input, the real detector in its
 * isolated world, and a vault in a temp directory sealed with an in-memory master key (no OS key
 * store is touched). The login page is tests/fixtures/browser/pan-6046-uat-server.mjs. Credentials
 * are made up and built at runtime.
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
import type { BrowserPasswordHostPort, ServerTab, ViewerOutput } from '../host-types.js';
import { createOsSeal } from '../passwords/os-seal.js';
import { createPasswordVaults, type BrowserPasswordVaults } from '../passwords/vaults.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

import { startPan6046Fixture } from '../../../../tests/fixtures/browser/pan-6046-uat-server.mjs';

const USERNAME = ['ada', 'example.test'].join('@');
const PASSWORD = ['fixture', 'login', String(6046)].join('-');

describe('saved passwords against real Chromium (PAN-6046, WI-25)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let site: { base: string; close: () => Promise<void> };
  let other: { base: string; close: () => Promise<void> };
  let vaults: BrowserPasswordVaults;

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    const passwords: BrowserPasswordHostPort = {
      availability: () => vaults.seal.availability(),
      vaultFor: (profileId) => vaults.vaultFor(profileId),
      settings: () => ({ offerToSave: true, fillRequiresReauth: false }),
      takeFillTicket: () => false,
      profileName: async () => 'Default',
    };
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
      passwords,
    });
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6046-passwords-slow-'));
    process.env.OVERDECK_HOME = home;
    const seal = createOsSeal({ platform: 'linux', passwordsDir: join(home, 'passwords'), homeTag: 't', machine: 'm', keyProvider: () => Buffer.alloc(32, 6) });
    vaults = createPasswordVaults({ passwordsDir: join(home, 'passwords'), seal, machine: 'm' });
    site = await startPan6046Fixture();
    other = await startPan6046Fixture();
  });

  afterAll(async () => {
    await stopServerBrowser();
    await site.close();
    await other.close();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('offers to save a login a person typed, saves it, fills it, and refuses a fill after the origin changed', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6046' }, url: `${site.base}/login`, force: true }));
    const status = async () => (await Effect.runPromise(host.getTab(tab.tabId))).navStatus;
    const loaded = (url: string) =>
      vi.waitFor(async () => expect(await status()).toMatchObject({ _tag: 'Success', url }), { timeout: 20_000, interval: 100 });
    await loaded(`${site.base}/login`);

    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, person: true }).pipe(Scope.provide(scope)),
    );
    const outputs: ViewerOutput[] = [];
    const read = async () => {
      outputs.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return outputs;
    };
    const ofType = async <T extends ViewerOutput['type']>(type: T) =>
      (await read()).filter((output): output is Extract<ViewerOutput, { type: T }> => output.type === type);
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const click = async (y: number) => {
      await send({ type: 'mouse', action: 'down', x: 200, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
      await send({ type: 'mouse', action: 'up', x: 200, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    };
    const fieldValues = () =>
      Effect.runPromise(
        host.withLiveTab(tab.tabId, (live: ServerTab) =>
          live.page.evaluate(() => [
            (document.getElementById('user') as HTMLInputElement | null)?.value ?? null,
            (document.getElementById('pass') as HTMLInputElement | null)?.value ?? null,
          ]),
        ),
      );

    // A person types a login and submits; the form goes away: the login worked.
    await click(60);
    await send({ type: 'text', text: USERNAME });
    await click(120);
    await send({ type: 'text', text: PASSWORD });
    await click(180);
    await vi.waitFor(async () => expect(await ofType('passwordSavePrompt')).not.toHaveLength(0), { timeout: 15_000, interval: 100 });
    const prompt = (await ofType('passwordSavePrompt')).at(-1)!.prompt!;
    expect(prompt).toMatchObject({ origin: site.base, username: USERNAME, mode: 'save' });
    expect(JSON.stringify(outputs)).not.toContain(PASSWORD);

    // Save stores it in the tab's profile.
    await send({ type: 'passwordSaveAnswer', promptId: prompt.promptId, action: 'save' });
    await vi.waitFor(
      async () => {
        const list = await vaults.vaultFor('default')!.list();
        expect(list.ok && list.value.entries.map((entry) => [entry.origin, entry.username])).toEqual([[site.base, USERNAME]]);
      },
      { timeout: 5_000, interval: 100 },
    );

    // A new document: focusing the username field offers the saved login; choosing it fills both fields.
    await send({ type: 'reload' });
    await loaded(`${site.base}/login`);
    outputs.length = 0;
    await vi.waitFor(
      async () => {
        // A click away first: a field that already has focus fires no new focus event.
        await click(320);
        await click(60);
        expect((await ofType('passwordField')).some((output) => output.field !== null)).toBe(true);
      },
      { timeout: 15_000, interval: 500 },
    );
    const field = (await ofType('passwordField')).filter((output) => output.field !== null).at(-1)!.field!;
    expect(field.suggestions).toEqual([expect.objectContaining({ username: USERNAME, origin: site.base, exactOrigin: true })]);
    await send({ type: 'passwordFill', requestId: 'fill-1', fieldToken: field.fieldToken, entryId: field.suggestions[0]!.entryId });
    await vi.waitFor(async () => expect(await ofType('passwordFillResult')).toEqual([{ type: 'passwordFillResult', requestId: 'fill-1', ok: true }]), {
      timeout: 10_000,
      interval: 100,
    });
    expect(await fieldValues()).toEqual([USERNAME, PASSWORD]);
    expect(JSON.stringify(outputs)).not.toContain(PASSWORD);

    // Focus again, then the tab moves to another origin before the fill: refused, nothing filled.
    await send({ type: 'reload' });
    await loaded(`${site.base}/login`);
    outputs.length = 0;
    await vi.waitFor(
      async () => {
        await click(320);
        await click(120);
        expect((await ofType('passwordField')).some((output) => output.field !== null)).toBe(true);
      },
      { timeout: 15_000, interval: 500 },
    );
    const stale = (await ofType('passwordField')).filter((output) => output.field !== null).at(-1)!.field!;
    await send({ type: 'navigate', url: `${other.base}/login` });
    await loaded(`${other.base}/login`);
    await send({ type: 'passwordFill', requestId: 'fill-2', fieldToken: stale.fieldToken, entryId: stale.suggestions[0]!.entryId });
    await vi.waitFor(
      async () =>
        expect((await ofType('passwordFillResult')).filter((output) => output.requestId === 'fill-2')).toEqual([
          { type: 'passwordFillResult', requestId: 'fill-2', ok: false, reason: 'origin-changed' },
        ]),
      { timeout: 10_000, interval: 100 },
    );
    expect(await fieldValues()).toEqual(['', '']);

    await Effect.runPromise(Scope.close(scope, Exit.void));
  }, 180_000);
});
