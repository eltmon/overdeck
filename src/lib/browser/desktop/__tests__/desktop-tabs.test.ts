import { BROWSER_NATIVE_UNSUPPORTED_COPY } from '@overdeck/contracts';
import { Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { browserErrorAnswer } from '../../../../dashboard/server/routes/browser.js';
import { toOperationError } from '../../agent-actions.js';
import { BrowserRenderError } from '../../host-errors.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../__tests__/browser-host-fakes.js';
import { buildNavigationPolicyInput, partitionBlockPatterns } from '../../navigation-policy.js';
import { desktopPages, fakeDesktop } from './desktop-fakes.js';
import {
  decideRender,
  DESKTOP_ATTACH_TIMEOUT_MS,
  DESKTOP_REATTACH_GRACE_MS,
  type RenderConditions,
  type RenderRequest,
} from '../desktop-tabs.js';

// PAN-6050 WI-8 (D-1, D-2, D-4, FR-6): the host's native tab seam, on a fake desktop channel.

const POLICY = buildNavigationPolicyInput({
  env: {}, trustedOrigins: [], dashboardPort: 3010, dashboardApiPort: 3011, traefikDomain: 'overdeck.localhost', cliproxyPort: 8317, keyProxyPort: 12436, privateNetwork: 'loopback',
});

function setup(options: { autoAttach?: boolean; hostReady?: boolean; nativeRender?: boolean } = {}) {
  const desktop = fakeDesktop(options);
  const pages = desktopPages();
  const h: HostHarness = hostHarness({
    config: { desktop: { nativeRender: options.nativeRender ?? true, previewTunnel: true, previewTunnelSet: false } },
    deps: { desktopChannel: desktop.channel, connectDesktopPage: pages.connect as never, navigationPolicy: async () => POLICY },
  });
  return { h, desktop, pages };
}

const OWNER = { kind: 'issue', issueId: 'PAN-1' } as const;
const snapshotOf = async (h: HostHarness, tabId: string) =>
  (await Effect.runPromise((await h.host()).listTabs({ includeHidden: true }))).tabs.find((tab) => tab.tabId === tabId)!;

afterEach(async () => {
  await stopServerBrowser();
  vi.useRealTimers();
});

describe('decideRender (D-2)', () => {
  const ALL: RenderConditions = { connected: true, hostReady: true, nativeRender: true, agentTabsNative: true };
  const PERSON: RenderRequest = { opener: 'person', url: 'https://example.com/' };

  it('renders desktop only when all six conditions hold', () => {
    expect(decideRender(PERSON, ALL)).toBe('desktop');
    expect(decideRender(PERSON, { ...ALL, connected: false })).toBe('server');
    expect(decideRender(PERSON, { ...ALL, hostReady: false })).toBe('server');
    expect(decideRender(PERSON, { ...ALL, nativeRender: false })).toBe('server');
    expect(decideRender({ ...PERSON, url: 'file:///home/a/notes.md' }, ALL)).toBe('server');
    expect(decideRender({ ...PERSON, requested: 'server' }, ALL)).toBe('server');
    expect(decideRender({ opener: 'agent', url: 'https://example.com/' }, { ...ALL, agentTabsNative: false })).toBe('server');
    expect(decideRender({ opener: 'agent', url: 'https://example.com/' }, ALL)).toBe('desktop');
  });
});

describe('opening a native tab (D-1)', () => {
  it('drives the desktop guest and never starts the engine', async () => {
    const { h, desktop, pages } = setup();
    const host = await h.host();
    const opened = await Effect.runPromise(host.openTab({ owner: OWNER, url: 'https://example.com/a' }));
    await settle();
    expect(opened.render).toBe('desktop');
    expect(desktop.commands[0]).toMatchObject({
      type: 'createTab',
      tabId: opened.tabId,
      url: 'about:blank',
      partition: { profileId: 'default', environmentId: null, incognito: false, proxy: null },
    });
    expect(pages.connect).toHaveBeenCalledWith(`ws://127.0.0.1:1/${opened.tabId}`);
    expect(pages.context.pagesOpened[0]!.gotos).toEqual(['https://example.com/a']);
    expect(h.createContexts).not.toHaveBeenCalled();
  });

  it("sends the address blocks of the tab's profile with every createTab (PAN-8474)", async () => {
    const { h, desktop } = setup();
    const host = await h.host();
    for (const profileId of ['default', 'agents']) {
      await Effect.runPromise(host.openTab({ owner: OWNER, profileId, url: 'https://example.com/a' }));
      await settle();
      const created = desktop.commands.filter((command) => command.type === 'createTab').at(-1);
      expect(created).toMatchObject({ partition: { profileId, blockedUrls: partitionBlockPatterns(POLICY, profileId) } });
    }
  });

  it('opens streamed when a person asks for it, or native render is off', async () => {
    const asked = setup();
    const streamed = await Effect.runPromise((await asked.h.host()).openTab({ owner: OWNER, render: 'server' }));
    expect(streamed.render).toBe('server');
    expect(asked.desktop.commands).toEqual([]);

    const off = setup({ nativeRender: false });
    expect((await Effect.runPromise((await off.h.host()).openTab({ owner: OWNER }))).render).toBe('server');
  });

  it('opens streamed with a notice when the desktop does not attach in 10 s (ac2)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { h, desktop } = setup({ autoAttach: false });
    const host = await h.host();
    let opened: { tabId: string } | undefined;
    void Effect.runPromise(host.openTab({ owner: OWNER, url: 'https://example.com/a' })).then((snapshot) => {
      opened = snapshot;
    });
    await vi.advanceTimersByTimeAsync(DESKTOP_ATTACH_TIMEOUT_MS - 1);
    expect(opened).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(opened).toBeDefined());
    const snapshot = await snapshotOf(h, opened!.tabId);
    expect(snapshot.render).toBe('server');
    expect(snapshot.renderNotice).toBe(BROWSER_NATIVE_UNSUPPORTED_COPY.attachTimeout);
    expect(desktop.commands.filter((command) => command.type === 'createTab').length).toBe(10);
    expect(desktop.commands.at(-1)).toEqual({ type: 'closeTab', tabId: opened!.tabId });
    expect(h.context.pagesOpened[0]!.gotos).toEqual(['https://example.com/a']);
  });
});

describe('a native tab whose guest goes away (D-4)', () => {
  const openNative = async (s: ReturnType<typeof setup>) => {
    const host = await s.h.host();
    const opened = await Effect.runPromise(host.openTab({ owner: OWNER, url: 'https://example.com/a' }));
    await settle();
    s.pages.context.pagesOpened[0]!.load('https://example.com/b');
    await settle();
    return opened.tabId;
  };

  it('is recreated natively at its last URL when the host layer returns within 10 s (ac3)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const s = setup();
    const tabId = await openNative(s);
    s.desktop.state.hostReady = false;
    s.desktop.detach(tabId, 'renderer-gone');
    await vi.advanceTimersByTimeAsync(3_000);
    s.desktop.setHostReady(true);
    await vi.waitFor(() => expect(s.pages.context.pagesOpened).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.pages.context.pagesOpened[1]!.gotos).toEqual(['https://example.com/b']);
    expect((await snapshotOf(s.h, tabId)).render).toBe('desktop');
  });

  it('reopens streamed at its last URL when the host layer does not return (ac3)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const s = setup();
    const tabId = await openNative(s);
    s.desktop.state.hostReady = false;
    s.desktop.detach(tabId, 'renderer-gone');
    await vi.advanceTimersByTimeAsync(DESKTOP_REATTACH_GRACE_MS);
    await vi.waitFor(() => expect(s.h.context.pagesOpened).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.h.context.pagesOpened[0]!.gotos).toEqual(['https://example.com/b']);
    expect((await snapshotOf(s.h, tabId)).render).toBe('server');
  });

  it('interrupts an agent call in flight: the page closes and the call answers browser_interrupted (ac4)', async () => {
    const s = setup();
    const tabId = await openNative(s);
    // Playwright fails a pending call with TargetClosedError once its connection closes.
    const inFlight = new Promise<never>((_resolve, reject) =>
      s.pages.browserCloses.push(() => reject(Object.assign(new Error('Target page, context or browser has been closed'), { name: 'TargetClosedError' }))),
    );
    s.desktop.detach(tabId, 'renderer-gone');
    const error = await inFlight.catch((cause: unknown) => toOperationError(cause));
    expect(error).toMatchObject({ code: 'browser_interrupted' });
  });
});

describe('Stream this tab / Render natively (FR-6, ac5)', () => {
  it('reopens the same tab in the other mode at its URL', async () => {
    const s = setup();
    const host = await s.h.host();
    const opened = await Effect.runPromise(host.openTab({ owner: OWNER, url: 'https://example.com/a' }));
    await settle();
    s.pages.context.pagesOpened[0]!.load('https://example.com/b');
    await settle();
    const streamed = await Effect.runPromise(host.renderTab(opened.tabId, 'server'));
    expect(streamed).toMatchObject({ tabId: opened.tabId, render: 'server' });
    await settle();
    expect(s.h.context.pagesOpened[0]!.gotos).toEqual(['https://example.com/b']);
    expect(s.desktop.commands.at(-1)).toEqual({ type: 'closeTab', tabId: opened.tabId });
  });

  it('answers same_render (400) and desktop_unavailable (409)', async () => {
    const s = setup();
    const host = await s.h.host();
    const streamed = await Effect.runPromise(host.openTab({ owner: OWNER, render: 'server' }));
    const same = await Effect.runPromise(Effect.flip(host.renderTab(streamed.tabId, 'server')));
    expect(same).toBeInstanceOf(BrowserRenderError);
    expect(browserErrorAnswer(same)).toEqual({ status: 400, body: { error: 'same_render', message: same.message } });

    s.desktop.state.connected = false;
    const unavailable = await Effect.runPromise(Effect.flip(host.renderTab(streamed.tabId, 'desktop')));
    expect(browserErrorAnswer(unavailable)).toEqual({
      status: 409,
      body: { error: 'desktop_unavailable', message: BROWSER_NATIVE_UNSUPPORTED_COPY.desktopUnavailable },
    });
    expect(Exit.isSuccess(await Effect.runPromise(Effect.exit(host.getTab(streamed.tabId))))).toBe(true);
  });
});

beforeEach(() => {
  vi.useRealTimers();
});
