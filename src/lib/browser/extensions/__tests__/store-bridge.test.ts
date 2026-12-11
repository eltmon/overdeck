import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import { Effect, Exit, Queue, Scope } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHROME_PROBE_BINDING, CHROME_PROBE_SCRIPT } from '../../chrome-probe-script.js';
import { parseProbePayload } from '../../chrome-probe.js';
import type { ViewerOutput } from '../../host-types.js';
import { closeOverdeckDatabase } from '../../../overdeck/infra.js';
import { hostHarness, settle, stopServerBrowser } from '../../__tests__/browser-host-fakes.js';
import type { PartitionExtensionRuntime } from '../partition-runtime.js';
import { registerExtensionRuntime } from '../runtime-registry.js';

// PAN-6048 WI-17: the Chrome Web Store bridge (§5.13).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const DETAIL = `https://chromewebstore.google.com/detail/probe/${A}`;
const originalHome = process.env.OVERDECK_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6048-store-bridge-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
});

afterEach(async () => {
  await stopServerBrowser();
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const runtime = {
  profileId: 'default',
  status: () => ({ profileId: 'default', state: 'loaded' as const, message: null }),
  extensions: () => [],
  session: () => null,
  withLock: <T>(work: () => Promise<T>) => work(),
  tabIdentity: { resolve: async () => ({ tabTargetId: 't', extensionTabId: 1 }), lastActivatedTabId: () => null, markActivated: () => undefined, forget: () => undefined },
  workers: () => null,
} as unknown as PartitionExtensionRuntime;

async function setup() {
  const harness = hostHarness();
  registerExtensionRuntime(harness.context as unknown as BrowserContext, Promise.resolve(runtime));
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const cdp = harness.context.cdps.get(page)!;
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  await settle();
  const seen: ViewerOutput[] = [];
  return {
    host,
    tabId: snapshot.tabId,
    load: async (url: string) => {
      page.load(url, 'Page');
      await settle();
    },
    release: async () => {
      await Effect.runPromise(viewer.input({ type: 'releaseControl' }));
      await settle();
    },
    storeInstall: async () => {
      cdp.emit('Runtime.bindingCalled', { name: CHROME_PROBE_BINDING, payload: JSON.stringify({ k: 'storeInstall', extensionId: A }), executionContextId: 3 });
      await settle();
    },
    outputs: async () => {
      seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return seen;
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const offers = (outputs: ViewerOutput[]) => outputs.filter((output) => output.type === 'extensionStoreOffer');
const installPrompts = (outputs: ViewerOutput[]) => outputs.filter((output) => output.type === 'extensionPrompt' && output.kind === 'install');

describe('store bridge', () => {
  it('offers Add to Overdeck on a detail page and clears it elsewhere', async () => {
    const view = await setup();
    await view.load(DETAIL);
    await view.load('https://example.com/');
    expect(offers(await view.outputs())).toEqual([
      { type: 'extensionStoreOffer', extensionId: A, installed: false },
      { type: 'extensionStoreOffer', extensionId: null },
    ]);
    await view.close();
  });

  it("turns the store's install click into an install prompt for a person, never while an agent controls the tab", async () => {
    const view = await setup();
    await view.load(DETAIL);
    await view.storeInstall();
    expect(installPrompts(await view.outputs())).toEqual([
      expect.objectContaining({ type: 'extensionPrompt', kind: 'install', extensionId: A }),
    ]);
    await view.release();
    await Effect.runPromise(view.host.claimForAgent(view.tabId, { agentId: 'agent-1', label: 'Work agent' }));
    await settle();
    await view.storeInstall();
    expect(installPrompts(await view.outputs())).toHaveLength(1);
    await view.close();
  });

  it('decodes only well-formed storeInstall events', () => {
    expect(parseProbePayload(JSON.stringify({ k: 'storeInstall', extensionId: A }))).toEqual({ kind: 'storeInstall', event: { extensionId: A } });
    expect(parseProbePayload(JSON.stringify({ k: 'storeInstall', extensionId: 'nope' }))).toBeNull();
  });
});

describe('the probe script store listener', () => {
  /** Runs the probe script on a page at `origin` and returns the click listeners it added. */
  function clickListeners(origin: string) {
    const added: Array<[string, boolean | undefined]> = [];
    const window: Record<string, unknown> = {
      addEventListener: (type: string, _listener: unknown, capture?: boolean) => void added.push([type, capture]),
    };
    window.window = window;
    window.top = window;
    const context = vm.createContext({
      ...window,
      window,
      globalThis: undefined,
      location: { origin, pathname: `/detail/probe/${A}` },
      document: { addEventListener: () => undefined, querySelectorAll: () => [], getSelection: () => null },
      [CHROME_PROBE_BINDING]: vi.fn(),
      Element: class {},
      setTimeout,
    });
    (context as Record<string, unknown>).globalThis = context;
    (context as Record<string, unknown>).window = context;
    (context as Record<string, unknown>).top = context;
    (context as Record<string, unknown>).addEventListener = window.addEventListener;
    vm.runInContext(CHROME_PROBE_SCRIPT, context);
    return added.filter(([type]) => type === 'click');
  }

  it('listens for store clicks only on https://chromewebstore.google.com', () => {
    expect(clickListeners('https://chromewebstore.google.com')).toEqual([['click', true]]);
    expect(clickListeners('https://chromewebstore.google.com.evil.test')).toEqual([]);
    expect(clickListeners('https://example.com')).toEqual([]);
  });
});
