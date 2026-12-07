import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts';

import { AgentBrowser, type AgentBrowserHost } from '../agent-browser.js';
import type { BrowserCaller } from '../agent-caller.js';
import { AgentPageOps } from '../agent-page-ops.js';
import { AgentSessions } from '../agent-sessions.js';
import type { ServerTab } from '../host-types.js';
import { buildNavigationPolicyInput } from '../navigation-policy.js';
import { SessionControl } from '../session-control.js';
import { claimForAgent } from '../tab-control.js';

// PAN-6042 WI-13: agent page operations against a fake host with real control lanes.

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const agent: BrowserCaller = {
  kind: 'agent',
  agentId: 'agent-pan-1',
  agentKind: 'agent',
  label: 'PAN-1 · work',
  scopes: [{ kind: 'issue', issueId: 'PAN-1' }],
  projectKey: 'overdeck',
  uploadRoots: ['/w/feature-pan-1', '/home/me/.overdeck/tmp'],
};

function fakeTab(tabId: string) {
  const mainFrame = { parentFrame: () => null };
  const locator = {
    scrollIntoViewIfNeeded: vi.fn(async () => undefined),
    boundingBox: vi.fn(async () => ({ x: 0, y: 0, width: 10, height: 10 })),
    click: vi.fn(async () => undefined),
    setInputFiles: vi.fn(async () => undefined),
    innerText: vi.fn(async () => 'Hello'),
    ariaSnapshot: vi.fn(async () => '- button "Go" [ref=e1]'),
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => 'https://example.com/',
    title: vi.fn(async () => 'Example'),
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    context: () => ({ newCDPSession: vi.fn() }),
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: vi.fn(async (script: unknown) =>
      typeof script === 'string' && script.includes('MutationObserver')
        ? true
        : { url: 'https://example.com/', title: 'Example', loading: false, visibleText: 'Hello' },
    ),
    ariaSnapshot: vi.fn(async () => '- button "Go" [ref=e1] [box=1,2,3,4]'),
    locator: vi.fn(() => locator),
  });
  const cdp = {
    send: vi.fn(async (method: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') return { result: { value: [] } };
      if (method === 'Page.captureScreenshot') return { data: PNG_1x1 };
      return {};
    }),
  };
  const tab = {
    tabId,
    page,
    cdp,
    control: new SessionControl(null),
    viewerSet: new Set(),
    dialog: null,
    fileChooser: null,
    loading: false,
    loadError: undefined,
    consoleEntries: [],
    networkEntries: [],
  };
  return { tab: tab as unknown as ServerTab, page, cdp, locator };
}

function setup() {
  const snapshots = new Map<string, BrowserTabSnapshot>();
  const live = new Map<string, ReturnType<typeof fakeTab>>();
  const viewers = new Map<string, number>();
  let next = 0;
  const add = (owner: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' }, profileId = 'agents') => {
    const tabId = `tab-${++next}`;
    snapshots.set(tabId, {
      tabId,
      owner,
      profileId,
      navStatus: { _tag: 'Success', url: 'https://example.com/', title: 'Example' },
      lifecycle: { _tag: 'Live' },
      canGoBack: false,
      canGoForward: false,
      viewport: { width: 1280, height: 800 },
      hidden: false,
      agent: null,
      createdAt: 't',
      updatedAt: 't',
    });
    live.set(tabId, fakeTab(tabId));
    viewers.set(tabId, 0);
    return tabId;
  };
  const host: AgentBrowserHost = {
    listTabs: async () =>
      [...snapshots.values()].map((snapshot) => {
        const agentId = live.get(snapshot.tabId)!.tab.control.agentId;
        return { ...snapshot, agent: agentId === null ? null : { id: agentId, label: agentId } };
      }),
    viewerCounts: async () => viewers,
    openTab: vi.fn(),
    closeTab: vi.fn(async () => undefined),
    withLiveTab: async (tabId, work) => work(live.get(tabId)!.tab),
    adjust: vi.fn(async () => undefined),
    observeTabEvents: () => () => undefined,
  };
  const sessions = new AgentSessions({
    tabs: async () => [...snapshots.values()].map((snapshot) => ({ snapshot, viewers: viewers.get(snapshot.tabId) ?? 0 })),
    claim: async (tabId, claim) => claimForAgent(live.get(tabId)!.tab, claim),
    protect: async () => () => undefined,
    closeTab: async () => undefined,
    atTabLimit: async () => false,
  });
  const policy = buildNavigationPolicyInput({
    env: {},
    trustedOrigins: [],
    dashboardPort: 3010,
    dashboardApiPort: 3011,
    traefikDomain: 'overdeck.localhost',
    cliproxyPort: 8317,
    keyProxyPort: 12436,
    privateNetwork: 'loopback',
  });
  const browser = new AgentBrowser({ host, sessions, policy: async () => policy, publishReveal: vi.fn(), agentProfile: async () => 'agents' });
  const ops = new AgentPageOps({ browser, sessions, overdeckHome: () => '/home/me/.overdeck', realpath: async (path) => path });
  return { ops, live, viewers, add };
}

const go = { selector: '#go' };

describe('reads and mutations under human control', () => {
  it('allows snapshot and query, and refuses act with browser_human_control', async () => {
    const fake = setup();
    const tabId = fake.add();
    await fake.live.get(tabId)!.tab.control.take('viewer-1');
    const snapshot = await fake.ops.snapshot(agent, {});
    expect(snapshot.untrusted).toBe(true);
    expect(String(snapshot.accessibilityTree)).toContain('button "Go"');
    await expect(fake.ops.query(agent, { what: 'text', target: go })).resolves.toEqual({ value: 'Hello', untrusted: true });
    await expect(fake.ops.act(agent, { action: 'click', target: go })).rejects.toMatchObject({ code: 'browser_human_control' });
  });
});

describe('act', () => {
  it('claims an unclaimed tab on the first act and returns effects', async () => {
    const fake = setup();
    const tabId = fake.add();
    const result = await fake.ops.act(agent, { action: 'click', target: go });
    expect(fake.live.get(tabId)!.tab.control.agentId).toBe('agent-pan-1');
    expect(fake.live.get(tabId)!.locator.click).toHaveBeenCalled();
    expect(result.effects).toMatchObject({ loading: false, newTabs: [], blockedPopups: 0 });
  });

  it('refuses an invalid action input with bad_request', async () => {
    const fake = setup();
    fake.add();
    await expect(fake.ops.act(agent, { action: 'fill', target: go })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('refuses an upload outside the caller roots and sets files from ~/.overdeck/tmp', async () => {
    const fake = setup();
    const tabId = fake.add();
    await expect(fake.ops.act(agent, { action: 'upload', target: go, paths: ['/etc/passwd'] })).rejects.toMatchObject({
      code: 'browser_upload_path_denied',
    });
    expect(fake.live.get(tabId)!.locator.setInputFiles).not.toHaveBeenCalled();
    await fake.ops.act(agent, { action: 'upload', target: go, paths: ['/home/me/.overdeck/tmp/a.png'] });
    expect(fake.live.get(tabId)!.locator.setInputFiles).toHaveBeenCalledWith(['/home/me/.overdeck/tmp/a.png'], expect.any(Object));
  });
});

describe('foreign-profile tabs (D-9)', () => {
  it('refuses an unattended default-profile tab, and denies evaluate while it is watched', async () => {
    const fake = setup();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' }, 'default');
    await expect(fake.ops.snapshot(agent, { tabId })).rejects.toMatchObject({ code: 'browser_profile_unattended' });
    await expect(fake.ops.act(agent, { tabId, action: 'click', target: go })).rejects.toMatchObject({ code: 'browser_profile_unattended' });
    fake.viewers.set(tabId, 1);
    await expect(fake.ops.snapshot(agent, { tabId })).resolves.toMatchObject({ untrusted: true });
    await expect(fake.ops.evaluate(agent, { tabId, expression: 'document.cookie' })).rejects.toMatchObject({
      code: 'browser_evaluate_profile_denied',
    });
    await expect(fake.ops.wait(agent, { tabId, fn: 'window.ready' })).rejects.toMatchObject({ code: 'browser_evaluate_profile_denied' });
  });
});

describe('screenshot', () => {
  it('answers unchanged without data when the page looks the same as last time', async () => {
    const fake = setup();
    fake.add();
    const first = await fake.ops.screenshot(agent, { ifChanged: true });
    expect(first).toMatchObject({ mimeType: 'image/png', data: PNG_1x1, width: 1, height: 1 });
    const second = await fake.ops.screenshot(agent, { ifChanged: true });
    expect(second).toEqual({ mimeType: 'image/png', width: 1, height: 1, unchanged: true });
  });

  it('draws ref labels for annotate and removes them after the capture', async () => {
    const fake = setup();
    const tabId = fake.add();
    await fake.ops.screenshot(agent, { annotate: true });
    const calls = fake.live.get(tabId)!.page.evaluate.mock.calls;
    const drawn = calls.find(([, arg]) => typeof arg === 'object' && arg !== null && 'items' in (arg as object));
    expect((drawn![1] as { items: Array<{ ref: string }> }).items[0]!.ref).toMatch(/-e1$/);
    expect(calls.some(([, arg]) => arg === 'data-overdeck-annotation')).toBe(true);
  });
  it('captures the full page beyond the viewport and says so (PAN-6043 D-15)', async () => {
    const fake = setup();
    const tabId = fake.add();
    const { send } = fake.live.get(tabId)!.cdp;
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (method: string) =>
      method === 'Page.getLayoutMetrics' ? { cssContentSize: { width: 1280, height: 4000 } } : base(method),
    );
    const answer = await fake.ops.screenshot(agent, { fullPage: true });
    expect(answer).toMatchObject({ mimeType: 'image/png', data: PNG_1x1, fullPage: true });
    const capture = fake.live.get(tabId)!.cdp.send.mock.calls.find(([method]) => method === 'Page.captureScreenshot');
    expect(capture![1]).toMatchObject({ format: 'png', captureBeyondViewport: true });
  });

  it('refuses fullPage with annotate or ifChanged', async () => {
    const fake = setup();
    fake.add();
    await expect(fake.ops.screenshot(agent, { fullPage: true, annotate: true })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(fake.ops.screenshot(agent, { fullPage: true, ifChanged: true })).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('evaluate and wait', () => {
  it('marks an evaluate answer untrusted and waits on the observe lane without fn', async () => {
    const fake = setup();
    const tabId = fake.add();
    fake.live.get(tabId)!.cdp.send.mockImplementation(async (method: string) => (method === 'Runtime.evaluate' ? { result: { value: 42 } } : {}));
    await expect(fake.ops.evaluate(agent, { expression: '6*7' })).resolves.toEqual({ value: 42, untrusted: true });
    await fake.live.get(tabId)!.tab.control.take('viewer-1');
    await expect(fake.ops.wait(agent, { url: 'example.com', timeoutMs: 1_000 })).resolves.toEqual({ ok: true });
  });
});
