import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  BrowserAutomationOpenInput,
  fixedViewportSize,
  type BrowserAppearance,
  type BrowserNote,
  type BrowserTabOwner,
  type BrowserTabSnapshot,
  type BrowserViewportSetting,
} from '@overdeck/contracts';

import { Exit, Schema } from 'effect';

import { AgentBrowser, environmentPortUrl, type AgentBrowserHost } from '../agent-browser.js';
import type { BrowserCaller } from '../agent-caller.js';
import { readConsole, readNetwork } from '../agent-logs.js';
import type { ObserveRuntime } from '../agent-observe-runtime.js';
import type { BrowserAgentError } from '../agent-refs.js';
import { AgentPageOps } from '../agent-page-ops.js';
import { AgentSessions } from '../agent-sessions.js';
import { emulate, environmentOf } from '../agent-environment.js';
import { harCapture } from '../agent-har.js';
import { intercept } from '../agent-intercept.js';
import { setRecordingForTests } from '../captures/tab-recording.js';
import type { BrowserHostInternals, ServerTab } from '../host-types.js';
import { feature as tabDownloads, saveBufferAsDownload } from '../tab-downloads.js';
import { buildNavigationPolicyInput } from '../navigation-policy.js';
import { SessionControl } from '../session-control.js';
import { assignOwner } from '../../fleet/owner-assign.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { claimForAgent } from '../tab-control.js';
import { PASSKEY_BINDING, PASSKEY_CANCEL } from '../passkey-watch-script.js';
import { feature as tabPasskeys } from '../tab-passkeys.js';

// PAN-6042 WI-12: agent tab operations against a fake host with real control lanes.

const agentA: BrowserCaller = {
  kind: 'agent',
  agentId: 'agent-pan-1',
  agentKind: 'agent',
  label: 'PAN-1 · work',
  scopes: [{ kind: 'issue', issueId: 'PAN-1' }],
  projectKey: 'overdeck',
  uploadRoots: [],
};

const POLICY = buildNavigationPolicyInput({
  env: {},
  trustedOrigins: ['http://localhost:3011'],
  dashboardPort: 3010,
  dashboardApiPort: 3011,
  traefikDomain: 'overdeck.localhost',
  cliproxyPort: 8317,
  keyProxyPort: 12436,
  privateNetwork: 'loopback',
});

function fakeTab(tabId: string) {
  const page = Object.assign(new EventEmitter(), {
    currentUrl: 'https://example.com/',
    url() {
      return this.currentUrl;
    },
    title: vi.fn(async () => 'Example'),
    mainFrame: () => ({}),
    evaluate: vi.fn(async () => true),
    viewportSize: () => ({ width: 1280, height: 800 }),
    goto: vi.fn(async function (this: { currentUrl: string }, url: string) {
      this.currentUrl = url;
    }),
    goBack: vi.fn(async () => null),
    goForward: vi.fn(async () => null),
    reload: vi.fn(async () => null),
  });
  const viewerOutputs: unknown[] = [];
  const tab = {
    tabId,
    page,
    cdp: { send: vi.fn(async () => ({})) },
    control: new SessionControl(null),
    viewerSet: new Set([{ id: 'viewer-1', canOperate: true, push: (output: unknown) => void viewerOutputs.push(output), selectMenu: null }]),
    dialog: null,
    fileChooser: null,
    loading: false,
    loadError: undefined,
  };
  return { tab: tab as unknown as ServerTab, page, viewerOutputs };
}

function fakeHost() {
  const notesByTab = new Map<string, BrowserNote[]>();
  const snapshots = new Map<string, BrowserTabSnapshot>();
  const live = new Map<string, ReturnType<typeof fakeTab>>();
  const viewers = new Map<string, number>();
  let next = 0;
  const add = (
    owner: BrowserTabOwner,
    profileId = 'agents',
    url = 'https://example.com/',
    executionHost?: BrowserTabSnapshot['executionHost'],
    render?: BrowserTabSnapshot['render'],
  ) => {
    const tabId = `tab-${++next}`;
    snapshots.set(tabId, {
      tabId,
      owner,
      profileId,
      ...(executionHost ? { executionHost } : {}),
      ...(render ? { render } : {}),
      navStatus: { _tag: 'Success', url, title: 'Example' },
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
    listTabs: async () => [...snapshots.values()].map((snapshot) => {
      const agentId = live.get(snapshot.tabId)?.tab.control.agentId ?? null;
      return { ...snapshot, agent: agentId === null ? null : { id: agentId, label: agentId } };
    }),
    viewerCounts: async () => viewers,
    openTab: vi.fn(async (input: { owner: BrowserTabOwner; url?: string; profileId?: string; executionHost?: BrowserTabSnapshot['executionHost'] }) =>
      snapshots.get(add(input.owner, input.profileId ?? 'default', input.url, input.executionHost))!),
    closeTab: vi.fn(async (tabId: string) => {
      snapshots.delete(tabId);
      live.delete(tabId);
    }),
    withLiveTab: async (tabId, work) => work(live.get(tabId)!.tab),
    // P3's `adjust` stand-in: a fixed setting sizes the page and every viewer hears the size.
    adjust: vi.fn(async (tabId: string, adjustment: { viewport?: BrowserViewportSetting; appearance?: BrowserAppearance }) => {
      const size = adjustment.viewport ? fixedViewportSize(adjustment.viewport) : null;
      if (!size) return;
      for (const viewer of live.get(tabId)!.tab.viewerSet) viewer.push({ type: 'viewport', ...size });
    }),
    observeTabEvents: () => () => undefined,
  };
  const sessions = new AgentSessions({
    tabs: async () => [...snapshots.values()].map((snapshot) => ({ snapshot, viewers: viewers.get(snapshot.tabId) ?? 0 })),
    claim: async (tabId, claim) => claimForAgent(live.get(tabId)!.tab, claim),
    protect: async () => () => undefined,
    closeTab: host.closeTab,
    atTabLimit: async () => false,
  });
  const publishReveal = vi.fn();
  const browser = new AgentBrowser({ host, sessions, policy: async () => POLICY, lookup: async () => ['93.184.215.14'], publishReveal, agentProfile: async () => 'agents', listNotes: async (tabId) => notesByTab.get(tabId) ?? [] });
  return { browser, host, sessions, live, viewers, add, publishReveal, notesByTab };
}

describe('open', () => {
  it('navigates the current tab, and with reuse false opens a new agents-profile tab in the agent scope', async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const status = await fake.browser.open(agentA, { url: 'https://example.org/next' });
    expect(status.tabId).toBe(tabId);
    expect(fake.live.get(tabId)!.page.goto).toHaveBeenCalledWith('https://example.org/next', expect.any(Object));
    expect(fake.host.openTab).not.toHaveBeenCalled();

    const opened = await fake.browser.open(agentA, { url: 'https://example.org/', reuse: false });
    expect(opened.tabId).not.toBe(tabId);
    expect(fake.host.openTab).toHaveBeenCalledWith({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://example.org/', profileId: 'agents', opener: 'agent' });
    expect(opened.profileId).toBe('agents');
  });

  it('opens a new tab in the profile agentProfile resolves for the owner (PAN-6042 D-9)', async () => {
    const fake = fakeHost()
    const managed = new AgentBrowser({
      host: fake.host,
      sessions: fake.sessions,
      policy: async () => POLICY,
      lookup: async () => ['93.184.215.14'],
      publishReveal: vi.fn(),
      agentProfile: async () => 'm-issue-PAN-1',
    })
    const opened = await managed.open(agentA, { reuse: false, show: false })
    expect(fake.host.openTab).toHaveBeenCalledWith({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'm-issue-PAN-1', opener: 'agent' })
    expect(opened.profileId).toBe('m-issue-PAN-1')
  });

  it('refuses a blocked URL and opens no tab', async () => {
    const fake = fakeHost();
    await expect(fake.browser.open(agentA, { url: 'http://127.0.0.1:3011/', reuse: false })).rejects.toMatchObject({
      code: 'browser_url_blocked',
      detail: { url: 'http://127.0.0.1:3011/', reason: 'control_plane' },
    });
    expect(fake.host.openTab).not.toHaveBeenCalled();
  });

  it('reveals a new tab once by default, and a reused tab only when asked', async () => {
    const fake = fakeHost();
    await fake.browser.open(agentA, { url: 'https://example.org/' });
    expect(fake.publishReveal).toHaveBeenCalledTimes(1);
    expect(fake.publishReveal).toHaveBeenCalledWith(expect.objectContaining({ owner: { kind: 'issue', issueId: 'PAN-1' }, label: 'PAN-1 · work' }));
    await fake.browser.open(agentA, { url: 'https://example.org/again' });
    expect(fake.publishReveal).toHaveBeenCalledTimes(1);
    await fake.browser.open(agentA, { show: true });
    expect(fake.publishReveal).toHaveBeenCalledTimes(2);
  });

  it('refuses an agent that names an owner', async () => {
    const fake = fakeHost();
    await expect(fake.browser.open(agentA, { owner: { kind: 'floating' } })).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('control', () => {
  it('fails browser_human_control while a viewer controls the tab, and browser_agent_mismatch for another agent', async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const live = fake.live.get(tabId)!;
    await live.tab.control.take('viewer-1');
    await expect(fake.browser.navigate(agentA, { tabId, url: 'https://example.org/' })).rejects.toMatchObject({ code: 'browser_human_control' });
    await live.tab.control.release('viewer-1');

    claimForAgent(live.tab, { agentId: 'agent-other', label: 'PAN-1 · review' });
    await expect(fake.browser.navigate(agentA, { tabId, url: 'https://example.org/' })).rejects.toMatchObject({ code: 'browser_agent_mismatch' });
  });

  it('runTeardown runs while a viewer controls the tab, without claiming it (PAN-6043 D-17)', async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const live = fake.live.get(tabId)!;
    await live.tab.control.take('viewer-1');
    const target = await fake.browser.resolveTarget(agentA, tabId);
    await expect(fake.browser.runTeardown(target, async (tab) => tab.tabId)).resolves.toBe(tabId);
    expect(live.tab.control.agentId).toBeNull();
    expect(fake.sessions.holds(agentA, tabId)).toBe(false);
  });

  it('hides out-of-scope tabs and unattended foreign-profile tabs', async () => {
    const fake = fakeHost();
    const other = fake.add({ kind: 'issue', issueId: 'PAN-2' });
    await expect(fake.browser.status(agentA, other)).rejects.toMatchObject({ code: 'tab_not_found' });
    const operatorTab = fake.add({ kind: 'issue', issueId: 'PAN-1' }, 'default');
    await expect(fake.browser.status(agentA, operatorTab)).rejects.toMatchObject({ code: 'browser_profile_unattended' });
    fake.viewers.set(operatorTab, 1);
    await expect(fake.browser.status(agentA, operatorTab)).resolves.toMatchObject({ tabId: operatorTab, visible: true });
  });
});

describe('a vendor whose write access has one owner (PAN-8213)', () => {
  it('gives an agent no tab on its pages, where the operator may be signed in, and leaves the others alone', async () => {
    const odb = setupOverdeckTestDb();
    try {
      const fake = fakeHost();
      const scope = { kind: 'issue', issueId: 'PAN-1' } as const;
      const [vendor, other] = [fake.add(scope), fake.add(scope)];
      fake.live.get(vendor)!.page.currentUrl = 'https://github.com/acme/shop/settings';
      const work = vi.fn(async () => 'ran');
      const run = async (tabId: string) => fake.browser.runMutation(agentA, await fake.browser.resolveTarget(agentA, tabId), work);
      await expect(run(vendor)).resolves.toBe('ran');

      assignOwner({ id: 'host', label: 'Ed', administers: true }, { vendor: 'github', account: 'acme', revision: 0 }, {
        id: 'host/mb_1', kind: 'bot', hostId: 'host', hostLabel: 'Desk', name: 'Ops', ownerId: 'operator:host', aliases: [], description: null, reachability: 'reachable', closed: null,
      }, [{ url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: ['Bearer', 'x'.repeat(20)].join(' ') }, access: 'write' }], Date.now());
      work.mockClear();
      await expect(run(vendor)).rejects.toMatchObject({ code: 'browser_vendor_owned' });
      const read = await fake.browser.resolveTarget(agentA, vendor);
      await expect(fake.browser.runRead(read, work)).rejects.toMatchObject({ code: 'browser_vendor_owned' });
      expect(work).not.toHaveBeenCalled();
      await expect(run(other)).resolves.toBe('ran');
    } finally {
      teardownOverdeckTestDb(odb);
    }
  });
});

describe('navigate, resize and appearance', () => {
  it('navigates with effects and records the claim', async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const { status, effects } = await fake.browser.navigate(agentA, { url: 'https://example.org/b' });
    expect(status.control).toMatchObject({ owner: 'agent', ownedByCaller: true });
    expect(effects.url).toEqual({ from: 'https://example.com/', to: 'https://example.org/b' });
    expect(fake.sessions.holds(agentA, tabId)).toBe(true);
  });

  it('sends every viewer the new viewport after a freeform resize', async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const result = await fake.browser.resize(agentA, { mode: 'freeform', width: 375, height: 812 });
    expect(result).toMatchObject({ tabId, setting: { _tag: 'Freeform', width: 375, height: 812 } });
    expect(fake.host.adjust).toHaveBeenCalledWith(tabId, { viewport: { _tag: 'Freeform', width: 375, height: 812 } });
    expect(fake.live.get(tabId)!.viewerOutputs).toContainEqual({ type: 'viewport', width: 375, height: 812 });
  });

  it("sets the appearance through P3's display setting", async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    await expect(fake.browser.appearance(agentA, { colorScheme: 'dark' })).resolves.toEqual({ tabId, colorScheme: 'dark' });
    await fake.browser.appearance(agentA, { colorScheme: 'system' });
    expect(fake.host.adjust).toHaveBeenNthCalledWith(1, tabId, { appearance: 'dark' });
    expect(fake.host.adjust).toHaveBeenNthCalledWith(2, tabId, { appearance: 'system' });
  });
});

describe('close and release', () => {
  it('closes a tab the agent opened and refuses one it neither opened nor drives', async () => {
    const fake = fakeHost();
    const theirs = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    await expect(fake.browser.close(agentA, theirs)).rejects.toMatchObject({ code: 'browser_agent_mismatch' });
    const opened = await fake.browser.open(agentA, { reuse: false, show: false });
    await fake.browser.close(agentA, opened.tabId!);
    expect(fake.host.closeTab).toHaveBeenCalledWith(opened.tabId);
  });

  it('release gives the tab back', async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    await fake.browser.navigate(agentA, { url: 'https://example.org/' });
    await fake.browser.release(agentA, tabId);
    expect(fake.live.get(tabId)!.tab.control.agentId).toBeNull();
    expect(fake.sessions.holds(agentA, tabId)).toBe(false);
  });

  it('reports no tab in status instead of failing', async () => {
    const fake = fakeHost();
    await expect(fake.browser.status(agentA)).resolves.toEqual({ tabId: null, url: null, title: null, loading: false, tabs: [] });
  });
});

describe('status downloads and environment (PAN-6043 D-18)', () => {
  const withEnvironment = (fake: ReturnType<typeof fakeHost>) =>
    new AgentBrowser({
      host: fake.host,
      sessions: fake.sessions,
      policy: async () => POLICY,
      lookup: async () => ['93.184.215.14'],
      publishReveal: vi.fn(),
      agentProfile: async () => 'agents',
      environmentOf,
    });

  it('lists the tab downloads, and omits them for an agent on a tab of another profile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-6043-status-'));
    try {
      const fake = fakeHost();
      const internals = { readConfig: () => ({ downloadsDir: dir }), now: Date.now, warn: () => undefined } as unknown as BrowserHostInternals;
      const own = fake.add({ kind: 'issue', issueId: 'PAN-1' });
      const foreign = fake.add({ kind: 'issue', issueId: 'PAN-1' }, 'default');
      fake.viewers.set(foreign, 1);
      for (const tabId of [own, foreign]) {
        const { tab } = fake.live.get(tabId)!;
        await tabDownloads.install!(tab, internals);
        await saveBufferAsDownload(tab, internals, 'a.pdf', Buffer.from('a'));
        await saveBufferAsDownload(tab, internals, 'b.pdf', Buffer.from('b'));
      }
      const status = await fake.browser.status(agentA, own);
      expect(status.downloads?.map((item) => item.fileName)).toEqual(['a.pdf', 'b.pdf']);
      expect((await fake.browser.status(agentA, foreign)).downloads).toBeUndefined();
      expect((await fake.browser.status({ kind: 'operator', label: 'Operator' }, foreign)).downloads).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports what is live: header names and the credentials origin only', async () => {
    const fake = fakeHost();
    const browser = withEnvironment(fake);
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const live = fake.live.get(tabId)!;
    Object.assign(live.page, { route: vi.fn(async () => undefined), unroute: vi.fn(async () => undefined) });
    const rt = { browser, overdeckHome: () => '/unused' };
    await emulate(rt, agentA, { offline: true, headers: { 'X-Test': 'header-secret' }, credentials: { username: 'u', password: 'pw-secret' } });
    await intercept(rt, agentA, { action: 'enable', patterns: ['**/a', '**/b'] });
    await harCapture(rt, agentA, { action: 'start' });
    setRecordingForTests(live.tab, { by: 'agent', owner: 'agent-pan-1', encoder: { evaluate: async () => undefined } as never, startedAt: 'rec-start' });
    const status = await browser.status(agentA, tabId);
    expect(status.environment).toEqual({
      offline: true,
      headers: ['X-Test'],
      geolocation: null,
      credentials: { origin: 'https://example.com' },
      media: null,
      interceptRules: 2,
      capture: { startedAt: expect.any(String), entries: 0 },
      recording: { startedAt: 'rec-start' },
    });
    expect(JSON.stringify(status)).not.toMatch(/header-secret|pw-secret/);
    setRecordingForTests(live.tab, null);
  });

  it('reports nothing live on an untouched tab', async () => {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    expect((await withEnvironment(fake).status(agentA, tabId)).environment).toEqual({
      offline: false,
      headers: [],
      geolocation: null,
      credentials: null,
      media: null,
      interceptRules: 0,
      capture: null,
      recording: null,
    });
  });
});

describe('notes (PAN-6041)', () => {
  const note = (id: string, tabId: string): BrowserNote => ({
    id,
    tabId,
    kind: 'region',
    page: {
      sanitizedUrl: 'https://operator.example/orders',
      title: 'Orders',
      viewportWidth: 1280,
      viewportHeight: 800,
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      capturedAt: '2026-12-06T12:00:00.000Z',
    },
    comment: `fix ${id}`,
    intent: 'change',
    priority: 'suggestion',
    elements: [],
    regions: [{ x: 0, y: 0, width: 10, height: 10 }],
    styleChanges: [],
    screenshot: null,
    screenshotFailed: false,
    images: [],
    createdAt: '2026-12-06T12:00:00.000Z',
  });

  it("reads an unattended foreign-profile tab's notes without changing the current tab", async () => {
    const fake = fakeHost();
    const mine = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    await fake.browser.status(agentA, mine);
    const operatorTab = fake.add({ kind: 'issue', issueId: 'PAN-1' }, 'default', 'https://operator.example/orders');
    fake.notesByTab.set(operatorTab, [note('n1', operatorTab), note('n2', operatorTab)]);
    fake.add({ kind: 'issue', issueId: 'PAN-2' });

    const read = await fake.browser.notes(agentA);
    expect(read.tabs.map((tab) => tab.tabId)).toEqual([operatorTab]);
    expect(read.tabs[0]).toMatchObject({ url: 'https://operator.example/orders', title: 'Example' });
    expect(read.tabs[0]!.notes.map((entry) => entry.id)).toEqual(['n1', 'n2']);
    expect(read.tabs[0]!.markdown.startsWith('## Design Feedback:')).toBe(true);
    expect(read.tabs[0]!.markdown).toContain(`**Browser tab id:** ${operatorTab}`);
    await expect(fake.browser.status(agentA)).resolves.toMatchObject({ tabId: mine });
  });

  it('returns a named tab even without notes, and refuses an out-of-scope tab as resolveTarget does', async () => {
    const fake = fakeHost();
    const mine = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    expect(await fake.browser.notes(agentA, mine)).toMatchObject({ tabs: [{ tabId: mine, notes: [] }] });
    const other = fake.add({ kind: 'issue', issueId: 'PAN-2' });
    fake.notesByTab.set(other, [note('n1', other)]);
    await expect(fake.browser.notes(agentA, other)).rejects.toMatchObject({ code: 'tab_not_found' });
    await expect(fake.browser.status(agentA, other)).rejects.toMatchObject({ code: 'tab_not_found' });
  });

describe('passkey requests (PAN-6046 FR-12)', () => {
  /** Installs the passkey watch on a fake tab and reports a pending request from https://a.test. */
  async function withPasskey() {
    const fake = fakeHost();
    const tabId = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const live = fake.live.get(tabId)!;
    const cdp = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({})) });
    Object.assign(live.tab, { cdp, closing: false });
    await tabPasskeys.install!(live.tab, {} as BrowserHostInternals);
    cdp.emit('Runtime.executionContextCreated', { context: { id: 5, origin: 'https://a.test', auxData: { isDefault: true } } });
    const report = (pending: boolean) =>
      cdp.emit('Runtime.bindingCalled', { name: PASSKEY_BINDING, payload: JSON.stringify({ pending, held: false }), executionContextId: 5 });
    report(true);
    return { fake, tabId, cdp, report };
  }

  it('reports the pending request in status with what to do about it', async () => {
    const { fake, tabId } = await withPasskey();
    const status = await fake.browser.status(agentA, tabId);
    expect(status.passkeyRequest?.origin).toBe('https://a.test');
    expect(status.passkeyRequest?.message).toContain('browser_dialog accept:false');
  });

  it('cancels it with dialog accept:false when no JavaScript dialog is open', async () => {
    const { fake, tabId, cdp, report } = await withPasskey();
    await fake.browser.dialog(agentA, { tabId, accept: false });
    expect(cdp.send).toHaveBeenCalledWith('Runtime.evaluate', { expression: expect.stringContaining(`${PASSKEY_CANCEL}"](false)`), contextId: 5 });
    report(false);
    expect((await fake.browser.status(agentA, tabId)).passkeyRequest).toBeNull();
  });

  it('refuses accept:true with bad_request', async () => {
    const { fake, tabId } = await withPasskey();
    await expect(fake.browser.dialog(agentA, { tabId, accept: true })).rejects.toMatchObject({
      code: 'bad_request',
      message: expect.stringContaining("can't provide"),
    });
  });

  it('adds the request to action effects', async () => {
    const { fake, tabId } = await withPasskey();
    const tab = fake.live.get(tabId)!.tab;
    expect(fake.browser.effectsHost(tab).passkeyRequest?.()).toEqual({ origin: 'https://a.test', message: expect.stringContaining("can't provide") });
  });
});

});

describe('environment-port target and the owner default host (PAN-6047 WI-22, D-24)', () => {
  const LINKED = { kind: 'linked', environmentId: 'env-laptop', label: 'laptop' } as const;
  const withDefault = (fake: ReturnType<typeof fakeHost>, host: typeof LINKED | { kind: 'local' }) =>
    new AgentBrowser({
      host: fake.host,
      sessions: fake.sessions,
      policy: async () => POLICY,
      lookup: async () => ['93.184.215.14'],
      publishReveal: vi.fn(),
      agentProfile: async () => 'agents',
      defaultExecutionHost: () => host,
    });

  it('resolves { port: 5173, path: "/x" } to http://localhost:5173/x and opens it', async () => {
    expect(environmentPortUrl({ kind: 'environment-port', port: 5173, path: '/x' })).toBe('http://localhost:5173/x');
    expect(environmentPortUrl({ kind: 'environment-port', port: 8443, protocol: 'https' })).toBe('https://localhost:8443/');
    const fake = fakeHost();
    await withDefault(fake, { kind: 'local' }).open(agentA, { target: { kind: 'environment-port', port: 5173, path: '/x' }, reuse: false });
    expect(fake.host.openTab).toHaveBeenCalledWith({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'http://localhost:5173/x', profileId: 'agents', opener: 'agent' });
  });

  it('refuses url and target together with bad_request', async () => {
    const fake = fakeHost();
    const both = { url: 'https://example.org/', target: { kind: 'environment-port', port: 5173 } } as const;
    await expect(fake.browser.open(agentA, both)).rejects.toMatchObject({ code: 'bad_request' });
    expect(Exit.isFailure(Schema.decodeUnknownExit(BrowserAutomationOpenInput)(both))).toBe(true);
    expect(fake.host.openTab).not.toHaveBeenCalled();
  });

  it('refuses a target on the dashboard API port as control_plane', async () => {
    const fake = fakeHost();
    await expect(fake.browser.open(agentA, { target: { kind: 'environment-port', port: 3011 }, reuse: false })).rejects.toMatchObject({
      code: 'browser_url_blocked',
      detail: { reason: 'control_plane' },
    });
  });

  it("opens the target with the owner's linked execution host", async () => {
    const fake = fakeHost();
    await withDefault(fake, LINKED).open(agentA, { target: { kind: 'environment-port', port: 5173 }, reuse: false });
    expect(fake.host.openTab).toHaveBeenCalledWith({
      owner: { kind: 'issue', issueId: 'PAN-1' },
      url: 'http://localhost:5173/',
      profileId: 'agents',
      executionHost: LINKED,
      opener: 'agent',
    });
  });

  it('opens a new linked tab instead of reusing a local current tab when the owner default is linked', async () => {
    const fake = fakeHost();
    const local = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    const status = await withDefault(fake, LINKED).open(agentA, { target: { kind: 'environment-port', port: 5173 } });
    expect(status.tabId).not.toBe(local);
    expect(fake.live.get(local)!.page.goto).not.toHaveBeenCalled();
    expect(fake.host.openTab).toHaveBeenCalledWith(expect.objectContaining({ executionHost: LINKED }));
    // The linked tab is reused once it is the current tab and its host is the owner's default.
    const again = await withDefault(fake, LINKED).open(agentA, { url: 'https://example.org/next' });
    expect(again.tabId).toBe(status.tabId);
    expect(fake.live.get(again.tabId)!.page.goto).toHaveBeenCalledWith('https://example.org/next', expect.any(Object));
  });
});

describe('bridged callers (PAN-6047 WI-20, D-25)', () => {
  const FLY = { kind: 'linked', environmentId: 'env-fly-abc', label: 'fly-abc' } as const;
  const bridged: BrowserCaller = { ...agentA, agentId: 'remote:env-fly-:conv-abc', label: 'Fix login on fly-abc', requiredHost: FLY } as BrowserCaller;

  it('cannot reach a local tab of its own issue, and opens its tabs on its own machine', async () => {
    const fake = fakeHost();
    const local = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    await expect(fake.browser.status(bridged, local)).rejects.toMatchObject({ code: 'tab_not_found' });
    await fake.browser.open(bridged, { url: 'https://example.org/' });
    expect(fake.live.get(local)!.page.goto).not.toHaveBeenCalled();
    expect(fake.host.openTab).toHaveBeenCalledWith({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://example.org/', profileId: 'agents', executionHost: FLY, opener: 'agent' });
    // Its own tab on its machine is reachable, and is reused by the next open.
    const status = await fake.browser.open(bridged, { url: 'https://example.org/next' });
    expect(fake.host.openTab).toHaveBeenCalledTimes(1);
    expect(fake.live.get(status.tabId)!.page.goto).toHaveBeenCalledWith('https://example.org/next', expect.any(Object));
  });
});

describe('render in browser_status (PAN-6050 WI-26)', () => {
  it('reports render desktop for a native tab and server otherwise (ac3)', async () => {
    const fake = fakeHost();
    const native = fake.add({ kind: 'issue', issueId: 'PAN-1' }, 'agents', 'https://example.com/', undefined, 'desktop');
    expect(await fake.browser.status(agentA, native)).toMatchObject({ tabId: native, render: 'desktop' });
    const streamed = fake.add({ kind: 'issue', issueId: 'PAN-1' });
    expect(await fake.browser.status(agentA, streamed)).toMatchObject({ tabId: streamed, render: 'server' });
  });

  it('does not reuse a desktop tab when the agent asks for a streamed one', async () => {
    const fake = fakeHost();
    fake.add({ kind: 'issue', issueId: 'PAN-1' }, 'agents', 'https://example.com/', undefined, 'desktop');
    await fake.browser.open(agentA, { url: 'https://example.org/', render: 'server' });
    expect(fake.host.openTab).toHaveBeenCalledWith(expect.objectContaining({ render: 'server', opener: 'agent' }));
  });
});

describe('a pending sign-in (PAN-7797)', () => {
  const CODED = 'https://slack.com/z?code=1234';

  function duringSignIn() {
    const fake = fakeHost();
    const owner = { kind: 'issue', issueId: 'PAN-1' } as const;
    const tabId = fake.add(owner, 'agents', CODED);
    const popup = fake.add(owner, 'agents', CODED);
    const free = fake.add(owner);
    const blocked = new Set<string>();
    const browser = new AgentBrowser({
      host: fake.host, sessions: fake.sessions, policy: async () => POLICY, lookup: async () => ['93.184.215.14'],
      publishReveal: vi.fn(), agentProfile: async () => 'agents', listNotes: async () => [], signInTabs: () => blocked,
    });
    const pages = new AgentPageOps({ browser, sessions: fake.sessions, overdeckHome: () => '/tmp' });
    const observe = { browser, sessions: fake.sessions, overdeckHome: () => '/tmp', secretDir: () => null } as ObserveRuntime;
    for (const id of [tabId, popup]) {
      blocked.add(id);
      fake.live.get(id)!.page.currentUrl = CODED;
      (fake.live.get(id)!.tab as { dialog: unknown }).dialog = { type: 'alert', message: 'code 1234', defaultValue: '' };
    }
    return { fake, browser, pages, observe, blocked, tabId, popup, free };
  }

  it('refuses every operation on the tab and on a popup of it, but not on another tab', async () => {
    const { browser, pages, observe, tabId, popup, free } = duringSignIn();
    for (const id of [tabId, popup]) {
      const operations: Record<string, () => Promise<unknown>> = {
        navigate: () => browser.navigate(agentA, { tabId: id, url: 'https://example.org/' }),
        open: () => browser.open(agentA, { tabId: id, url: 'https://example.org/' }),
        notes: () => browser.notes(agentA, id),
        dialog: () => browser.dialog(agentA, { tabId: id, accept: true }),
        resize: () => browser.resize(agentA, { tabId: id, mode: 'freeform', width: 400, height: 400 }),
        appearance: () => browser.appearance(agentA, { tabId: id, colorScheme: 'dark' }),
        snapshot: () => pages.snapshot(agentA, { tabId: id }),
        screenshot: () => pages.screenshot(agentA, { tabId: id }),
        act: () => pages.act(agentA, { tabId: id, action: 'press', key: 'Enter' } as never),
        query: () => pages.query(agentA, { tabId: id } as never),
        evaluate: () => pages.evaluate(agentA, { tabId: id, expression: '1' } as never),
        wait: () => pages.wait(agentA, { tabId: id } as never),
        console: () => readConsole(observe, agentA, { tabId: id } as never),
        network: () => readNetwork(observe, agentA, { tabId: id } as never),
        har: () => harCapture(observe, agentA, { tabId: id, action: 'start' } as never),
        intercept: () => intercept(observe, agentA, { tabId: id, action: 'list' } as never),
        emulate: () => emulate(observe, agentA, { tabId: id, offline: true } as never),
        operator: () => browser.navigate({ kind: 'operator', label: 'Operator' }, { tabId: id, url: 'https://example.org/' }),
      };
      for (const [name, run] of Object.entries(operations)) {
        await expect(run(), name).rejects.toMatchObject({ code: 'browser_sign_in_pending' });
      }
    }
    await expect(browser.navigate(agentA, { tabId: free, url: 'https://example.org/' })).resolves.toMatchObject({ status: { tabId: free } });
  });

  it('status and tabs answer only the origin and no title, dialog or download', async () => {
    const { browser, tabId } = duringSignIn();
    // Without a current tab the agent must choose; the choices name no title of the page either.
    const choice = (await browser.navigate(agentA, { url: 'https://example.org/' }).catch((error: unknown) => error)) as BrowserAgentError;
    expect(choice.code).toBe('browser_tab_required');
    const candidates = choice.detail?.['candidates'] as Array<{ tabId: string; title: string | null }>;
    expect(candidates.find((tab) => tab.tabId === tabId)?.title || null).toBeNull();
    const status = await browser.status(agentA, tabId);
    expect(status).toMatchObject({ tabId, url: 'https://slack.com', title: null });
    expect(status).not.toHaveProperty('dialog');
    expect(status).not.toHaveProperty('downloads');
    expect((await browser.tabs(agentA)).find((tab) => tab.tabId === tabId)).toMatchObject({ url: 'https://slack.com', title: null });
    expect(JSON.stringify([status, await browser.tabs(agentA), await browser.notes(agentA)])).not.toContain('1234');
  });

  it('release and close still work', async () => {
    const { fake, browser, tabId } = duringSignIn();
    fake.sessions.recordOpened(agentA, tabId);
    await browser.release(agentA, tabId);
    await browser.close(agentA, tabId);
    expect(fake.host.closeTab).toHaveBeenCalledWith(tabId);
  });

  it('keeps back what work brings that was running when the sign-in began', async () => {
    const { browser, blocked, free } = duringSignIn();
    const target = await browser.resolveTarget(agentA, free);
    await expect(browser.runRead(target, async () => { blocked.add(free); return 'typed 1234'; })).rejects.toMatchObject({ code: 'browser_sign_in_pending' });
    blocked.delete(free);
    await expect(browser.runMutation(agentA, target, async () => { blocked.add(free); throw new Error('typed 1234'); })).rejects.toMatchObject({ code: 'browser_sign_in_pending' });
  });
});
