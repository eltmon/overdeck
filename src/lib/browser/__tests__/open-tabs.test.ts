import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROTECTION_PROBE_TIMEOUT_MS } from '../memory-saver.js';
import { ownerKey, type OwnerWork } from '../owner-work.js';
import type { ServerBrowserDeps } from '../server-browser.js';
import type { StoredTabRow } from '../stored-tabs.js';
import { FakeRequest, hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-7711 D-2: the list of all open tabs, on the real host over fake pages.

const FINISHED: OwnerWork = { work: 'finished', finishedAt: Date.parse('2026-12-20T00:00:00.000Z'), title: 'Old work' };
const OPEN: OwnerWork = { work: 'open', finishedAt: null, title: null };
const UNKNOWN: OwnerWork = { work: 'unknown', finishedAt: null, title: null };
const done: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };
const active: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-2' };
const unclear: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-3' };

const works = new Map([[ownerKey(done), FINISHED], [ownerKey(active), OPEN], [ownerKey(unclear), UNKNOWN]]);
const ownerWork: NonNullable<ServerBrowserDeps['ownerWork']> = async () => works;

const setup = (deps: Partial<ServerBrowserDeps> = {}) => hostHarness({ deps: { ownerWork, ...deps } });
const list = async (h: HostHarness) => Effect.runPromise((await h.host()).openTabs);
const open = async (h: HostHarness, owner: BrowserTabOwner, url = 'https://a.test/'): Promise<BrowserTabSnapshot> => {
  const opened = await Effect.runPromise((await h.host()).openTab({ owner, url }));
  await settle();
  return opened;
};
const only = async (h: HostHarness) => (await list(h)).tabs[0]!;
const pageCdp = (h: HostHarness) => h.context.cdps.get(h.context.pagesOpened[0]!)!;

const storedRow = (tabId: string, issueId: string, createdAt: number): StoredTabRow => ({
  tab_id: tabId, owner_kind: 'issue', owner_ref: issueId, profile_id: 'default', url: `https://${tabId}.test/`, title: tabId,
  history_json: null, scroll_json: null, viewport_json: '{"width":1280,"height":800}', hidden: 0, opener_tab_id: null,
  position: createdAt, created_at: createdAt, updated_at: createdAt,
});
const storeOf = (rows: StoredTabRow[]) => ({ listRows: async () => rows, insert: async () => {}, update: async () => {}, remove: async () => {} });

afterEach(async () => {
  await stopServerBrowser();
  vi.useRealTimers();
});

describe('the list of open tabs (PAN-7711)', () => {
  it('gives owner, title, age and state, and marks a free tab of finished work closable', async () => {
    const h = setup();
    const opened = await open(h, done);
    h.context.pagesOpened[0]!.load('https://a.test/page', 'Page');
    await settle();
    expect(await list(h)).toEqual({
      maxTabs: 32,
      tabs: [{
        tabId: opened.tabId, url: 'https://a.test/page', title: 'Page', owner: done, ownerTitle: 'Old work', work: 'finished',
        finishedAt: '2026-12-20T00:00:00.000Z', openedAt: opened.createdAt, loaded: true, hidden: false, use: null, closable: true,
      }],
    });
  });

  it('lists closable tabs first, then unknown, then open work, the oldest first in each group', async () => {
    const h = setup({
      store: storeOf([
        storedRow('open-old', 'PAN-2', 1), storedRow('done-new', 'PAN-1', 5), storedRow('unknown', 'PAN-3', 2),
        storedRow('done-old', 'PAN-1', 3), storedRow('open-new', 'PAN-2', 4),
      ]),
    });
    const { tabs } = await list(h);
    expect(tabs.map((tab) => tab.tabId)).toEqual(['done-old', 'done-new', 'unknown', 'open-old', 'open-new']);
    expect(tabs.map((tab) => tab.closable)).toEqual([true, true, false, false, false]);
    expect(tabs.every((tab) => !tab.loaded)).toBe(true);
    // Pages of unloaded tabs are not started for the list.
    expect(h.createContexts).not.toHaveBeenCalled();
  });

  it('lists finished work in use after the closable tabs', async () => {
    const h = setup({ store: storeOf([storedRow('free', 'PAN-1', Date.now() + 60_000), storedRow('open', 'PAN-2', 1)]) });
    const held = await open(h, done);
    await Effect.runPromise((await h.host()).protect(held.tabId, 'test'));
    expect((await list(h)).tabs.map((tab) => tab.tabId)).toEqual(['free', held.tabId, 'open']);
  });

  it('shows screen while a viewer is attached', async () => {
    const h = setup();
    const { tabId } = await open(h, done);
    const scope = Effect.runSync(Scope.make());
    await Effect.runPromise((await h.host()).attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)));
    expect(await only(h)).toMatchObject({ use: 'screen', closable: false });
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(await only(h)).toMatchObject({ use: null, closable: true });
  });

  it('shows agent while something holds the tab', async () => {
    const h = setup();
    const { tabId } = await open(h, done);
    const release = await Effect.runPromise((await h.host()).protect(tabId, 'recording'));
    expect(await only(h)).toMatchObject({ use: 'agent', closable: false });
    release();
    expect(await only(h)).toMatchObject({ use: null, closable: true });
  });

  it('shows loading while a page is being made for a tab without a viewer', async () => {
    const h = setup({ store: storeOf([storedRow('restored', 'PAN-1', 1)]) });
    let release = () => {};
    h.context.gate = new Promise<void>((resolve) => { release = resolve; });
    const loading = Effect.runPromise((await h.host()).loadTab('restored'));
    await settle();
    expect(await only(h)).toMatchObject({ use: 'loading', closable: false });
    release();
    await loading;
  });

  it('shows typing for unsent input, also on a page that a POST made', async () => {
    const h = setup();
    await open(h, done);
    const page = h.context.pagesOpened[0]!;
    page.emit('request', new FakeRequest('https://a.test/form', page.mainFrameRef, '', 'POST'));
    page.currentUrl = 'https://a.test/form';
    page.emit('framenavigated', page.mainFrameRef);
    await settle();
    // The result page of a POST alone may be closed.
    expect(await only(h)).toMatchObject({ use: null, closable: true });
    pageCdp(h).probe = { edited: true, audio: false, pdf: false };
    expect(await only(h)).toMatchObject({ use: 'typing', closable: false });
  });

  it('shows audio for playing media, and lets a PDF go', async () => {
    const h = setup();
    await open(h, done);
    pageCdp(h).probe = { edited: false, audio: true, pdf: false };
    expect(await only(h)).toMatchObject({ use: 'audio', closable: false });
    pageCdp(h).probe = { edited: false, audio: false, pdf: true };
    expect(await only(h)).toMatchObject({ use: null, closable: true });
  });

  it('shows unknown for a page that does not answer in 2 s', async () => {
    const h = setup();
    await open(h, done);
    pageCdp(h).hold = (method) => (method === 'Page.getFrameTree' ? new Promise(() => {}) : undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reading = only(h);
    await settle();
    await vi.advanceTimersByTimeAsync(PROTECTION_PROBE_TIMEOUT_MS);
    expect(await reading).toMatchObject({ use: 'unknown', closable: false });
  });

  it('never calls a tab whose page crashed for good closable', async () => {
    const h = setup();
    await open(h, done);
    for (let crash = 1; crash <= 3; crash++) {
      const page = h.context.pagesOpened.at(-1)!;
      page.load('https://a.test/', 'A');
      await settle();
      page.crash();
      await settle();
    }
    expect(await only(h)).toMatchObject({ work: 'finished', url: 'https://a.test/', loaded: false, use: null, closable: false });
  });

  it('asks no page of open work', async () => {
    const h = setup();
    const { tabId } = await open(h, active);
    const before = pageCdp(h).methods().filter((method) => method === 'Page.getFrameTree').length;
    expect(await only(h)).toMatchObject({ tabId, work: 'open', closable: false });
    expect(pageCdp(h).methods().filter((method) => method === 'Page.getFrameTree')).toHaveLength(before);
  });

  it('is no view: the last-viewed time and the Memory Saver idle time stay as they are', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const hour = 60 * 60_000;
    const h = setup({
      recovery: { subscribeResume: () => () => {}, readClock: () => {} },
      memorySaver: {
        policy: () => ({ enabled: true, idleMs: 4 * hour }), now: () => Date.now(), awake: () => true,
        memoryLevel: () => 'none', subscribeMemorySamples: () => () => {},
      },
    });
    const { tabId } = await open(h, done);
    const host = await h.host();
    const viewedAt = () => Effect.runPromise(host.withLiveTab(tabId, async (tab) => tab.lastViewedAt));
    const before = await viewedAt();
    await vi.advanceTimersByTimeAsync(3 * hour);
    expect(await only(h)).toMatchObject({ tabId, loaded: true });
    expect(await viewedAt()).toBe(before);
    await vi.advanceTimersByTimeAsync(hour);
    await settle();
    expect(await only(h)).toMatchObject({ tabId, loaded: false, closable: true });
  });

  it('closes nothing without an owner-work source: every owner is unknown', async () => {
    const h = hostHarness();
    await open(h, done);
    expect(await only(h)).toMatchObject({ work: 'unknown', closable: false });
  });
});
