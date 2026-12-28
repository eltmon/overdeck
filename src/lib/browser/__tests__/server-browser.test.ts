// PAN-6037: the browser host core against fake Playwright objects. Real-Chromium coverage is
// in the slow test of the real-chromium-check item.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserTabSnapshot, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { archiveConversation, createConversation } from '../../overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { createSqliteClosedTabStore } from '../closed-tab-store.js';
import { ownerKey, type OwnerWork } from '../owner-work.js';
import { defaultServerBrowserDeps } from '../server-browser-deps.js';

import { ServerBrowser } from '../server-browser.js';
import type { StoredTabRow } from '../stored-tabs.js';
import { hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

const decodeSnapshot = Schema.decodeUnknownSync(BrowserTabSnapshot);

const issue: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };
const conversation: BrowserTabOwner = { kind: 'conversation', name: 'conv-a' };

const open = (input: Parameters<ServerBrowser['Service']['openTab']>[0]) =>
  Effect.gen(function* () {
    return yield* (yield* ServerBrowser).openTab(input);
  });

const failureOf = <A, E>(effect: Effect.Effect<A, E, ServerBrowser>) => effect.pipe(Effect.flip);

afterEach(async () => {
  await stopServerBrowser();
});

describe('ServerBrowser core (PAN-6037)', () => {
  it('never launches Chromium at construction', async () => {
    const harness = hostHarness();
    const status = await harness.run(Effect.gen(function* () {
      return yield* (yield* ServerBrowser).status;
    }));
    expect(harness.createContexts).not.toHaveBeenCalled();
    expect(status.engine).toMatchObject({ ok: true, provider: 'bundled', running: false, sandbox: true });
    expect(status.tabs).toEqual({ total: 0, live: 0, maxTabs: 32 });
  });

  it('lists tabs per owner and shows hidden tabs only when asked', async () => {
    const harness = hostHarness();
    const issueTab = await harness.run(open({ owner: issue, url: 'https://a.test' }));
    const issueHidden = await harness.run(open({ owner: issue, hidden: true }));
    const convTab = await harness.run(open({ owner: conversation }));
    const convHidden = await harness.run(open({ owner: conversation, hidden: true }));
    const list = (filter: Parameters<ServerBrowser['Service']['listTabs']>[0]) =>
      harness.run(Effect.gen(function* () {
        return (yield* (yield* ServerBrowser).listTabs(filter)).tabs.map((tab) => tab.tabId);
      }));
    expect(await list({ owner: issue })).toEqual([issueTab.tabId]);
    expect(await list({ owner: conversation })).toEqual([convTab.tabId]);
    expect(await list({ owner: issue, includeHidden: true })).toEqual([issueTab.tabId, issueHidden.tabId]);
    expect(await list({ owner: conversation, includeHidden: true })).toEqual([convTab.tabId, convHidden.tabId]);
    expect(harness.createContexts).toHaveBeenCalledTimes(1);
    decodeSnapshot(issueTab);
  });

  it('refuses a tab past browser.max_tabs', async () => {
    const harness = hostHarness({ config: { maxTabs: 2 } });
    await harness.run(open({ owner: issue }));
    await harness.run(open({ owner: issue }));
    const refused = await harness.run(failureOf(open({ owner: issue })));
    expect(refused).toMatchObject({ _tag: 'BrowserTabLimitError', maxTabs: 2 });
  });

  it('installs the console and network diagnostics on every page it creates (PAN-6042)', async () => {
    const harness = hostHarness();
    await harness.run(open({ owner: issue }));
    const page = harness.context.pagesOpened[0]!;
    expect(page.listenerCount('console')).toBe(1);
    expect(page.listenerCount('response')).toBe(1);
    expect(page.listenerCount('requestfailed')).toBeGreaterThanOrEqual(2);
  });

  it('publishes the assigned agent on claim and agent null on release, and re-applies the blocks (PAN-6042)', async () => {
    const harness = hostHarness();
    const opened = await harness.run(open({ owner: issue }));
    const service = () => harness.run(Effect.gen(function* () {
      return yield* ServerBrowser;
    }));
    const browser = await service();
    const release = await harness.run(browser.claimForAgent(opened.tabId, { agentId: 'agent-pan-1', label: 'PAN-1 · work' }));
    await settle();
    expect((await harness.run(browser.getTab(opened.tabId))).agent).toEqual({ id: 'agent-pan-1', label: 'PAN-1 · work' });
    const cdp = harness.context.cdps.get(harness.context.pagesOpened[0]!)!;
    const blocked = cdp.sent.filter((entry) => entry.method === 'Network.setBlockedURLs');
    expect((blocked.at(-1)!.params as { urls: string[] }).urls).toContain('*://10.*');

    release();
    await settle();
    expect((await harness.run(browser.getTab(opened.tabId))).agent).toBeNull();
    const after = cdp.sent.filter((entry) => entry.method === 'Network.setBlockedURLs');
    expect((after.at(-1)!.params as { urls: string[] }).urls).not.toContain('*://10.*');
    expect(await harness.run(browser.viewerCounts)).toEqual(new Map([[opened.tabId, 0]]));
    await expect(harness.run(browser.withLiveTab(opened.tabId, async (tab) => tab.tabId))).resolves.toBe(opened.tabId);
  });

  it('sets LoadFailed from a main-frame request failure and ignores ERR_ABORTED', async () => {
    const harness = hostHarness();
    const opened = await harness.run(open({ owner: issue }));
    const page = harness.context.pagesOpened[0]!;
    const get = () => harness.run(Effect.gen(function* () {
      return yield* (yield* ServerBrowser).getTab(opened.tabId);
    }));

    page.load('https://a.test/', 'A');
    await settle();
    expect((await get()).navStatus).toEqual({ _tag: 'Success', url: 'https://a.test/', title: 'A' });

    page.fail('https://b.test/', 'net::ERR_ABORTED');
    await settle();
    expect((await get()).navStatus).toMatchObject({ _tag: 'Loading', url: 'https://b.test/' });

    page.fail('http://localhost:9/', 'net::ERR_CONNECTION_REFUSED');
    await settle();
    expect(decodeSnapshot(await get()).navStatus).toEqual({
      _tag: 'LoadFailed',
      url: 'http://localhost:9/',
      title: '',
      code: -102,
      description: 'ERR_CONNECTION_REFUSED',
    });
  });

  it('normalizes navigate URLs and rejects unsupported ones', async () => {
    const harness = hostHarness();
    const opened = await harness.run(open({ owner: issue }));
    const navigate = (url: string) =>
      Effect.gen(function* () {
        return yield* (yield* ServerBrowser).navigate(opened.tabId, url);
      });
    const refused = await harness.run(failureOf(navigate('javascript:alert(1)')));
    expect(refused).toMatchObject({ _tag: 'BrowserInvalidUrlError', reason: 'unsupported-protocol' });
    await harness.run(navigate('localhost:3000'));
    expect(harness.context.pagesOpened[0]!.gotos).toEqual(['http://localhost:3000/']);
  });

  it('validates owners: unknown conversations and malformed issue ids', async () => {
    const harness = hostHarness();
    expect(await harness.run(failureOf(open({ owner: { kind: 'conversation', name: 'nobody' } })))).toMatchObject({
      _tag: 'BrowserOwnerNotFoundError',
      reason: 'missing',
    });
    expect(await harness.run(failureOf(open({ owner: { kind: 'issue', issueId: 'not an id' } })))).toMatchObject({
      _tag: 'BrowserOwnerNotFoundError',
      reason: 'invalid',
    });
    const lower = await harness.run(open({ owner: { kind: 'issue', issueId: 'pan-7' } }));
    expect(lower.owner).toEqual({ kind: 'issue', issueId: 'PAN-7' });
    expect(harness.createContexts).toHaveBeenCalledTimes(1);
  });

  it('reports an engine that cannot start as BrowserUnavailableError and in status', async () => {
    const harness = hostHarness({
      engine: {
        access: async () => {
          throw new Error('ENOENT');
        },
      },
    });
    const refused = await harness.run(failureOf(open({ owner: issue })));
    expect(refused).toMatchObject({
      _tag: 'BrowserUnavailableError',
      reason: 'engine_not_installed',
      fixCommand: null,
    });
    const status = await harness.run(Effect.gen(function* () {
      return yield* (yield* ServerBrowser).status;
    }));
    expect(status.engine).toMatchObject({ ok: false, reason: 'engine_not_installed' });
  });

  it('launches with the sandbox setting and the chosen executable', async () => {
    const harness = hostHarness({ config: { sandbox: false } });
    await harness.run(open({ owner: issue }));
    expect(harness.contextsOptions()).toMatchObject({ sandbox: false, profilesDir: '/test/browser/profiles' });
    expect(await harness.contextsOptions()!.executable()).toBe('/test/chromium-1243/chrome-linux64/chrome');
  });

  it('closes a tab and its page, and fails for an unknown tab', async () => {
    const harness = hostHarness();
    const opened = await harness.run(open({ owner: issue }));
    const close = (tabId: string) =>
      Effect.gen(function* () {
        return yield* (yield* ServerBrowser).closeTab(tabId);
      });
    await harness.run(close(opened.tabId));
    expect(harness.context.pagesOpened[0]!.closed).toBe(true);
    expect(await harness.run(failureOf(close(opened.tabId)))).toMatchObject({ _tag: 'BrowserTabNotFoundError' });
  });

  it('builds from a restore list with a damaged row, warning once and listing the rest', async () => {
    const row = (tabId: string, overrides: Partial<StoredTabRow> = {}): StoredTabRow => ({
      tab_id: tabId,
      owner_kind: 'issue',
      owner_ref: 'PAN-1',
      profile_id: 'default',
      url: `https://${tabId}.test/`,
      title: tabId,
      history_json: null,
      scroll_json: null,
      viewport_json: '{"width":1280,"height":800}',
      hidden: 0,
      opener_tab_id: null,
      position: 0,
      created_at: 0,
      updated_at: 0,
      ...overrides,
    });
    const harness = hostHarness({
      deps: {
        store: {
          listRows: async () => [row('good-a'), row('broken', { history_json: '{not json' }), row('good-b', { position: 1 })],
          insert: async () => {},
          update: async () => {},
          remove: async () => {},
        },
      },
    });
    const listed = await harness.run(Effect.gen(function* () {
      return yield* (yield* ServerBrowser).listTabs({ includeHidden: true });
    }));
    expect(listed.tabs.map((tab) => tab.tabId)).toEqual(['good-a', 'good-b']);
    expect(listed.tabs[0]).toMatchObject({
      lifecycle: { _tag: 'Unloaded', reason: 'restored' },
      navStatus: { _tag: 'Success', url: 'https://good-a.test/', title: 'good-a' },
    });
    expect(harness.warnings).toHaveLength(1);
    expect(harness.warnings[0]).toContain('broken');
    expect(harness.createContexts).not.toHaveBeenCalled();
  });

  describe('single-flight loads (review of b51fa68b)', () => {
    const restoredStore = () => ({
      listRows: async (): Promise<StoredTabRow[]> => [
        {
          tab_id: 'restored',
          owner_kind: 'issue',
          owner_ref: 'PAN-1',
          profile_id: 'default',
          url: 'https://a.test/',
          title: 'A',
          history_json: null,
          scroll_json: null,
          viewport_json: '{"width":1280,"height":800}',
          hidden: 0,
          opener_tab_id: null,
          position: 0,
          created_at: 0,
          updated_at: 0,
        },
      ],
      insert: async () => {},
      update: async () => {},
      remove: async () => {},
    });

    it('opens one page for two concurrent loads of an unloaded tab', async () => {
      const harness = hostHarness({ deps: { store: restoredStore() } });
      const host = await harness.host();
      let release = () => {};
      harness.context.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = Effect.runPromise(host.loadTab('restored'));
      await settle();
      const second = Effect.runPromise(host.navigate('restored', 'https://b.test/'));
      await settle();
      release();
      await Promise.all([first, second]);
      expect(harness.context.pagesOpened).toHaveLength(1);
      await Effect.runPromise(host.closeTab('restored'));
      expect(harness.context.pagesOpened.filter((page) => !page.closed)).toHaveLength(0);
    });

    it('leaves no page running when the tab closes while it loads', async () => {
      const harness = hostHarness({ deps: { store: restoredStore() } });
      const host = await harness.host();
      const loading = Effect.runPromise(Effect.flip(host.loadTab('restored')));
      await Effect.runPromise(host.closeTab('restored'));
      expect(await loading).toMatchObject({ _tag: 'BrowserTabNotFoundError' });
      await settle();
      expect(harness.context.pagesOpened.filter((page) => !page.closed)).toHaveLength(0);
      expect((await Effect.runPromise(host.status)).tabs).toMatchObject({ total: 0, live: 0 });
    });

    it('counts an open once, so the cap admits exactly max_tabs tabs', async () => {
      const harness = hostHarness({ config: { maxTabs: 3 } });
      const host = await harness.host();
      await Effect.runPromise(host.openTab({ owner: issue }));
      let release = () => {};
      harness.context.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const outcomes: Array<Promise<string>> = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        outcomes.push(
          Effect.runPromise(host.openTab({ owner: issue, url: 'https://a.test' })).then(
            () => 'ok',
            (error: unknown) => (error as { _tag?: string })._tag ?? 'error',
          ),
        );
        await settle();
      }
      release();
      expect(await Promise.all(outcomes)).toEqual(['ok', 'ok', 'BrowserTabLimitError', 'BrowserTabLimitError']);
    });
  });
});

describe('finished work makes room at the limit (PAN-7711)', () => {
  const finished: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-9' };
  const FINISHED: OwnerWork = { work: 'finished', finishedAt: 0, title: null };
  const row = (tabId: string, owner: BrowserTabOwner, createdAt: number): StoredTabRow => ({
    tab_id: tabId, owner_kind: owner.kind, owner_ref: owner.kind === 'issue' ? owner.issueId : owner.kind === 'conversation' ? owner.name : null,
    profile_id: 'default', url: `https://${tabId}.test/`, title: tabId, history_json: null, scroll_json: null,
    viewport_json: '{"width":1280,"height":800}', hidden: 0, opener_tab_id: null, position: createdAt, created_at: createdAt, updated_at: createdAt,
  });
  /** A restarted host with 32 restored tabs, of which `count` belong to finished work, and a clock. */
  const restarted = (count: number, owner = finished, deps: Parameters<typeof hostHarness>[0] = {}) => {
    let now = 1_000_000;
    const recorded: string[] = [];
    const rows = Array.from({ length: 32 }, (_, index) => (index < count ? row(`done-${index}`, owner, 100 + index) : row(`open-${index}`, issue, index)));
    const harness = hostHarness({
      ...deps,
      deps: {
        now: () => now,
        store: { listRows: async () => rows, insert: async () => {}, update: async () => {}, remove: async () => {} },
        ownerWork: async () => new Map([[ownerKey(finished), FINISHED]]),
        closedTabs: { ...createSqliteClosedTabStore(), record: async (tab) => String(recorded.push(tab.tabId)), remove: async () => true },
        ...deps.deps,
      },
    });
    const ids = async () => (await Effect.runPromise((await harness.host()).listTabs({ includeHidden: true }))).tabs.map((tab) => tab.tabId);
    return { harness, recorded, ids, advance: (ms: number) => void (now += ms) };
  };

  it('closes the oldest of 18 tabs of finished work, and 32 tabs stay open', async () => {
    const { harness, recorded, ids, advance } = restarted(18);
    await harness.host();
    advance(120_000);
    const opened = await harness.run(open({ owner: issue }));
    const after = await ids();
    expect(after).toHaveLength(32);
    expect(after).toContain(opened.tabId);
    expect(after).not.toContain('done-0');
    expect(recorded).toEqual(['done-0']);
  });

  it('closes nothing in the first 2 minutes after a restart', async () => {
    const { harness, recorded, ids, advance } = restarted(18);
    await harness.host();
    advance(119_999);
    expect(await harness.run(failureOf(open({ owner: issue })))).toMatchObject({ _tag: 'BrowserTabLimitError', maxTabs: 32 });
    expect(await ids()).toHaveLength(32);
    expect(recorded).toEqual([]);
  });

  it('refuses when every tab belongs to open work, and names the list of open tabs', async () => {
    const { harness, ids, advance } = restarted(0);
    await harness.host();
    advance(120_000);
    const refused = await harness.run(failureOf(open({ owner: issue })));
    expect(refused).toMatchObject({ _tag: 'BrowserTabLimitError', maxTabs: 32, message: expect.stringContaining('Open tabs…') });
    expect(await ids()).toHaveLength(32);
  });

  it('closes nothing for an open that its owner or address refuses', async () => {
    const { harness, ids, advance } = restarted(18);
    await harness.host();
    advance(120_000);
    await harness.run(failureOf(open({ owner: { kind: 'conversation', name: 'gone' } })));
    await harness.run(failureOf(open({ owner: issue, url: 'javascript:alert(1)' })));
    expect(await ids()).toHaveLength(32);
  });

  it('lets one of two opens in when one tab of finished work is left', async () => {
    const { harness, ids, advance } = restarted(1);
    const host = await harness.host();
    advance(120_000);
    const outcomes = await Promise.all([1, 2].map(() => Effect.runPromise(host.openTab({ owner: issue })).then(() => 'ok', (error: { _tag: string }) => error._tag)));
    expect(outcomes.sort()).toEqual(['BrowserTabLimitError', 'ok']);
    expect(await ids()).toHaveLength(32);
  });

  it('sweeps the restored tabs of work that finished a day ago, and stops with the host', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { harness, recorded, ids, advance } = restarted(18);
      await harness.host();
      advance(24 * 60 * 60_000);
      vi.advanceTimersByTime(10 * 60_000);
      await settle();
      expect(recorded).toHaveLength(18);
      expect(await ids()).toHaveLength(14);
      await stopServerBrowser();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("knows an archived conversation and keeps its tab's address with the dependencies the server uses", async () => {
    const originalHome = process.env.OVERDECK_HOME;
    const home = mkdtempSync(join(tmpdir(), 'pan-7711-make-room-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    try {
      createConversation({ name: 'conv-old', tmuxSession: 'conv-conv-old', cwd: home });
      archiveConversation('conv-old');
      const owner: BrowserTabOwner = { kind: 'conversation', name: 'conv-old' };
      const { ownerWork, closedTabs } = defaultServerBrowserDeps();
      const { harness, ids, advance } = restarted(1, owner, { deps: { ownerWork, closedTabs } });
      await harness.host();
      advance(120_000);
      await harness.run(open({ owner: { kind: 'floating' } }));
      expect(await ids()).not.toContain('done-0');
      expect(await createSqliteClosedTabStore().list(owner)).toEqual([expect.objectContaining({ url: 'https://done-0.test/', title: 'done-0' })]);
    } finally {
      await stopServerBrowser();
      closeOverdeckDatabase();
      if (originalHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
