import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Schema, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { RESTORE_SAVE_DEBOUNCE_MS } from '../server-browser.js';
import { readStoredTabs, type StoredTab, type StoredTabRow } from '../stored-tabs.js';
import { createSqliteTabStore } from '../tab-store.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

const rows = () => getOverdeckDatabase().prepare('SELECT * FROM browser_tabs ORDER BY position').all() as StoredTabRow[];

describe('browser restore list (PAN-6037, §5.9)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6037-browser-tabs-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await stopServerBrowser();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const harnessWithStore = () => hostHarness({ deps: { store: createSqliteTabStore() } });
  const openTab = async (harness: HostHarness, url: string) =>
    Effect.runPromise((await harness.host()).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url }));

  it('inserts a row when a tab opens', async () => {
    const harness = harnessWithStore();
    const opened = await openTab(harness, 'https://a.test');
    await settle();
    expect(rows()).toEqual([
      expect.objectContaining({ tab_id: opened.tabId, owner_kind: 'issue', owner_ref: 'PAN-1', url: 'https://a.test/', hidden: 0 }),
    ]);
  });

  it('writes the new URL, title and history 1 s after a navigation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = harnessWithStore();
    const opened = await openTab(harness, 'https://a.test');
    await settle();
    const page = harness.context.pagesOpened[0]!;
    harness.context.cdps.get(page)!.history = {
      currentIndex: 1,
      entries: [{ url: 'https://a.test/' }, { url: 'https://b.test/' }],
    };
    page.load('https://b.test/', 'Page B');
    await settle();
    await vi.advanceTimersByTimeAsync(RESTORE_SAVE_DEBOUNCE_MS - 1);
    expect(rows()[0]).toMatchObject({ url: 'https://a.test/', title: '' });
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(rows()[0]).toMatchObject({ tab_id: opened.tabId, url: 'https://b.test/', title: 'Page B' });
    expect(JSON.parse(rows()[0]!.history_json!)).toEqual({ entries: ['https://a.test/', 'https://b.test/'], index: 1 });
  });

  it('writes the viewport a controlling viewer resized the tab to (PAN-6038, D-8)', async () => {
    const harness = harnessWithStore();
    const opened = await openTab(harness, 'https://a.test');
    await settle();
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      (await harness.host())
        .attachViewer({ tabId: opened.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 })
        .pipe(Scope.provide(scope)),
    );
    await Effect.runPromise(viewer.input({ type: 'resize', width: 1024, height: 700 }));
    await settle();
    expect(JSON.parse(rows()[0]!.viewport_json)).toEqual({ width: 1024, height: 700 });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it('deletes the row when the tab closes', async () => {
    const harness = harnessWithStore();
    const opened = await openTab(harness, 'https://a.test');
    await settle();
    await Effect.runPromise((await harness.host()).closeTab(opened.tabId));
    await settle();
    expect(rows()).toEqual([]);
  });

  it('restores saved tabs as Unloaded{restored} with their URL and title in a new host', async () => {
    const first = harnessWithStore();
    const opened = await openTab(first, 'https://a.test');
    await settle();
    const page = first.context.pagesOpened[0]!;
    first.context.cdps.get(page)!.history = {
      currentIndex: 1,
      entries: [{ url: 'https://a.test/' }, { url: 'https://a.test/page' }],
    };
    page.load('https://a.test/page', 'Page A');
    await settle();
    // A graceful stop saves each live tab's URL, title, history and scroll.
    await stopServerBrowser();

    const second = harnessWithStore();
    const listed = await Effect.runPromise((await second.host()).listTabs({ includeHidden: true }));
    expect(listed.tabs).toEqual([
      expect.objectContaining({
        tabId: opened.tabId,
        owner: { kind: 'issue', issueId: 'PAN-1' },
        lifecycle: { _tag: 'Unloaded', reason: 'restored' },
        navStatus: { _tag: 'Success', url: 'https://a.test/page', title: 'Page A' },
        canGoBack: true,
      }),
    ]);
    expect(second.createContexts).not.toHaveBeenCalled();

    await Effect.runPromise((await second.host()).loadTab(opened.tabId));
    expect(second.context.pagesOpened[0]!.gotos).toEqual(['https://a.test/page']);
  });
});

describe('browser restore list chrome_json (PAN-6039, §6.2)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6039-browser-chrome-'));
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

  const storedTab = (tabId: string, chrome?: StoredTab['chrome']): StoredTab => ({
    tabId,
    owner: { kind: 'issue', issueId: 'PAN-1' },
    profileId: 'default',
    url: 'https://a.test/',
    title: 'A',
    history: null,
    scroll: null,
    viewport: { width: 1280, height: 800 },
    hidden: false,
    openerTabId: null,
    position: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...(chrome === undefined ? {} : { chrome }),
  });

  it('round-trips the viewport setting and mute, and an old row decodes to the defaults', async () => {
    const store = createSqliteTabStore();
    await store.insert(storedTab('tab-a', { viewportSetting: { _tag: 'Preset', presetId: 'iphone-se', orientation: 'landscape' }, muted: true }));
    await store.insert(storedTab('tab-b'));
    await store.update('tab-b', { chrome: { viewportSetting: { _tag: 'Freeform', width: 800, height: 600 }, muted: false } });
    await store.insert({ ...storedTab('tab-c'), position: 2 });
    const warnings: string[] = [];
    const tabs = await readStoredTabs(store, (message) => warnings.push(message));
    expect(Object.fromEntries(tabs.map((tab) => [tab.tabId, tab.chrome]))).toEqual({
      'tab-a': { viewportSetting: { _tag: 'Preset', presetId: 'iphone-se', orientation: 'landscape' }, muted: true },
      'tab-b': { viewportSetting: { _tag: 'Freeform', width: 800, height: 600 }, muted: false },
      'tab-c': { viewportSetting: { _tag: 'Fill' }, muted: false },
    });
    expect(warnings).toEqual([]);
  });

  it('restores a tab with a damaged chrome_json with the default chrome and one warning', async () => {
    const store = createSqliteTabStore();
    await store.insert(storedTab('tab-a', { viewportSetting: { _tag: 'Fill' }, muted: true }));
    await store.insert({ ...storedTab('tab-b'), position: 2 });
    getOverdeckDatabase().prepare("UPDATE browser_tabs SET chrome_json = '{not json' WHERE tab_id = 'tab-a'").run();
    getOverdeckDatabase().prepare(`UPDATE browser_tabs SET chrome_json = '{"viewportSetting":{"_tag":"Huge"},"muted":1}' WHERE tab_id = 'tab-b'`).run();
    const warnings: string[] = [];
    const tabs = await readStoredTabs(store, (message) => warnings.push(message));
    expect(tabs.map((tab) => [tab.tabId, tab.chrome])).toEqual([
      ['tab-a', { viewportSetting: { _tag: 'Fill' }, muted: false }],
      ['tab-b', { viewportSetting: { _tag: 'Fill' }, muted: false }],
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('tab-a, tab-b');
  });

  it("restores a floating tab's group from owner_ref (PAN-6039 D-18)", async () => {
    const store = createSqliteTabStore();
    await store.insert({ ...storedTab('tab-g'), owner: { kind: 'floating', group: 'g1' } });
    await store.insert({ ...storedTab('tab-plain'), owner: { kind: 'floating' }, position: 2 });
    expect(rows().map((row) => [row.tab_id, row.owner_kind, row.owner_ref])).toEqual([
      ['tab-g', 'floating', 'g1'],
      ['tab-plain', 'floating', null],
    ]);
    const harness = hostHarness({ deps: { store } });
    const listed = await Effect.runPromise((await harness.host()).listTabs({ includeHidden: true }));
    expect(listed.tabs.map((tab) => tab.owner)).toEqual([{ kind: 'floating', group: 'g1' }, { kind: 'floating' }]);
  });

  it("puts a restored tab's stored chrome in its snapshot", async () => {
    const store = createSqliteTabStore();
    await store.insert(storedTab('tab-a', { viewportSetting: { _tag: 'Freeform', width: 800, height: 600 }, muted: true }));
    await store.insert({ ...storedTab('tab-b'), position: 2 });
    const harness = hostHarness({ deps: { store } });
    const listed = await Effect.runPromise((await harness.host()).listTabs({ includeHidden: true }));
    const byId = new Map(listed.tabs.map((tab) => [tab.tabId, tab]));
    expect(byId.get('tab-a')).toMatchObject({ viewportSetting: { _tag: 'Freeform', width: 800, height: 600 }, muted: true });
    expect(byId.get('tab-b')).not.toHaveProperty('viewportSetting');
    expect(byId.get('tab-b')).not.toHaveProperty('muted');
  });
});

describe('browser restore list execution_environment_id (PAN-6047, §5.7)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6047-browser-exec-host-'));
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

  const storedTab = (tabId: string, executionEnvironmentId?: string | null): StoredTab => ({
    tabId,
    owner: { kind: 'issue', issueId: 'PAN-1' },
    profileId: 'default',
    url: 'https://a.test/',
    title: 'A',
    history: null,
    scroll: null,
    viewport: { width: 1280, height: 800 },
    hidden: false,
    openerTabId: null,
    position: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...(executionEnvironmentId === undefined ? {} : { executionEnvironmentId }),
  });

  it('decodes a tab snapshot without executionHost as local', () => {
    const listed = Schema.decodeUnknownSync(BrowserTabSnapshot)({
      tabId: 'tab-1',
      owner: { kind: 'issue', issueId: 'PAN-1' },
      profileId: 'default',
      navStatus: { _tag: 'Idle' },
      lifecycle: { _tag: 'Live' },
      canGoBack: false,
      canGoForward: false,
      viewport: { width: 1280, height: 800 },
      hidden: false,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    });
    expect(listed.executionHost).toEqual({ kind: 'local' });
  });

  it('persists execution_environment_id and restores a linked snapshot with the link label', async () => {
    const store = createSqliteTabStore();
    await store.insert(storedTab('tab-linked', 'env-fly'));
    await store.insert({ ...storedTab('tab-gone', 'env-gone'), position: 2 });
    await store.insert({ ...storedTab('tab-local'), position: 3 });
    expect(rows().map((row) => [row.tab_id, row.execution_environment_id])).toEqual([
      ['tab-linked', 'env-fly'],
      ['tab-gone', 'env-gone'],
      ['tab-local', null],
    ]);
    const harness = hostHarness({ deps: { store, linkLabel: (id) => (id === 'env-fly' ? 'fly-box' : null) } });
    const listed = await Effect.runPromise((await harness.host()).listTabs({ includeHidden: true }));
    expect(listed.tabs.map((tab) => [tab.tabId, tab.executionHost])).toEqual([
      ['tab-linked', { kind: 'linked', environmentId: 'env-fly', label: 'fly-box' }],
      ['tab-gone', { kind: 'linked', environmentId: 'env-gone', label: 'unlinked machine' }],
      ['tab-local', { kind: 'local' }],
    ]);
  });

  it('adds execution_environment_id to a database that lacks the column', async () => {
    getOverdeckDatabase().exec(
      "CREATE TABLE `browser_tabs` (`tab_id` text PRIMARY KEY NOT NULL, `owner_kind` text NOT NULL, `owner_ref` text, `profile_id` text NOT NULL, `url` text, `title` text NOT NULL DEFAULT '', `history_json` text, `scroll_json` text, `viewport_json` text NOT NULL, `hidden` integer NOT NULL DEFAULT 0, `opener_tab_id` text, `position` integer NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL, `chrome_json` text)",
    );
    const columns = () =>
      (getOverdeckDatabase().prepare('PRAGMA table_info(browser_tabs)').all() as Array<{ name: string }>).map((column) => column.name);
    expect(columns()).not.toContain('execution_environment_id');
    await createSqliteTabStore().listRows();
    expect(columns()).toContain('execution_environment_id');
  });
});
