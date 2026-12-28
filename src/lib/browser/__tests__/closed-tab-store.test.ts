import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { CLOSED_TABS_MAX_ROWS, createSqliteClosedTabStore } from '../closed-tab-store.js';
import { documentUrlOf, mintDocumentGrant } from '../documents/document-grants.js';
import { createSqliteProfileStore } from '../profile-store.js';

// PAN-7711 D-5: the addresses of tabs that Overdeck closed.

const originalHome = process.env.OVERDECK_HOME;
const conversation: BrowserTabOwner = { kind: 'conversation', name: 'conv-a' };
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7711-closed-tabs-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const snapshot = (over: Partial<BrowserTabSnapshot> = {}): BrowserTabSnapshot => ({
  tabId: 'tab-1',
  owner: conversation,
  profileId: 'default',
  executionHost: { kind: 'local' },
  navStatus: { _tag: 'Success', url: 'https://a.test/page', title: 'Page A' },
  lifecycle: { _tag: 'Unloaded', reason: 'restored' },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});
const at = (url: string, title = '') => ({ navStatus: { _tag: 'Success' as const, url, title } });

describe('closed-tab store (PAN-7711)', () => {
  it('keeps a tab for its owner over a reopened database, newest first', async () => {
    let clock = 1_000;
    const store = createSqliteClosedTabStore({ now: () => clock });
    const id = await store.record(snapshot());
    clock = 2_000;
    await store.record(snapshot(at('https://b.test/', 'Page B')));
    closeOverdeckDatabase();
    const listed = await createSqliteClosedTabStore().list(conversation);
    expect(listed.map((tab) => tab.url)).toEqual(['https://b.test/', 'https://a.test/page']);
    expect(listed[1]).toEqual({
      closedTabId: id, url: 'https://a.test/page', title: 'Page A', profileId: 'default', closedAt: new Date(1_000).toISOString(), executionHost: { kind: 'local' },
    });
    expect(await createSqliteClosedTabStore().list({ kind: 'conversation', name: 'conv-b' })).toEqual([]);
  });

  it('finds the tabs of an issue in any letter case, with the machine they browsed from', async () => {
    const store = createSqliteClosedTabStore({ linkLabel: (id) => (id === 'env-1' ? 'Desk' : null) });
    await store.record(snapshot({ owner: { kind: 'issue', issueId: 'pan-1' }, executionHost: { kind: 'linked', environmentId: 'env-1', label: 'Old name' } }));
    expect((await store.list({ kind: 'issue', issueId: 'Pan-1' })).map((tab) => tab.executionHost)).toEqual([{ kind: 'linked', environmentId: 'env-1', label: 'Desk' }]);
  });

  it.each([
    ['an incognito tab', { profileId: 'incognito' }],
    ['a hidden tab', { hidden: true }],
    ['a tab that never loaded a page', { navStatus: { _tag: 'Idle' as const } }],
    ['a blank tab', at('about:blank')],
    ['an extension page', at(`chrome-extension://${'a'.repeat(32)}/options.html`)],
    ['a document whose file is not known any more', at(`https://${'f'.repeat(32)}.doc.overdeck.invalid/index.html`)],
  ])('keeps no row for %s', async (_name, over) => {
    const store = createSqliteClosedTabStore();
    expect(await store.record(snapshot(over))).toBeNull();
    expect(await store.list(conversation)).toEqual([]);
  });

  it('keeps a local document as its file address', async () => {
    const file = join(home, 'report.html');
    writeFileSync(file, '<p>report</p>');
    const store = createSqliteClosedTabStore();
    await store.record(snapshot(at(documentUrlOf(await mintDocumentGrant(file)), 'Report')));
    expect((await store.list(conversation)).map((tab) => tab.url)).toEqual([pathToFileURL(file).href]);
  });

  it('keeps the 500 newest rows', async () => {
    let clock = 0;
    const store = createSqliteClosedTabStore({ now: () => ++clock, projectForOwner: async () => null });
    for (let index = 0; index <= CLOSED_TABS_MAX_ROWS; index++) await store.record(snapshot(at(`https://site-${index}.test/`)));
    const urls = (await store.list(conversation)).map((tab) => tab.url);
    expect(urls).toHaveLength(CLOSED_TABS_MAX_ROWS);
    expect(urls.at(-1)).toBe('https://site-1.test/');
  });

  it('removes one row, the rows of a project, and all rows', async () => {
    const store = createSqliteClosedTabStore({ projectForOwner: async (owner) => (owner.kind === 'issue' ? 'overdeck' : null) });
    const issue: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };
    const id = await store.record(snapshot());
    await store.record(snapshot({ owner: issue }));
    await store.record(snapshot(at('https://b.test/')));
    expect(await store.remove(id!)).toBe(true);
    expect(await store.remove(id!)).toBe(false);
    expect(await store.clear('overdeck')).toBe(1);
    expect(await store.list(issue)).toEqual([]);
    expect(await store.list(conversation)).toHaveLength(1);
    expect(await store.clear()).toBe(1);
  });

  it('loses the rows of a deleted profile', async () => {
    const store = createSqliteClosedTabStore();
    await store.record(snapshot({ profileId: 'p-gone' }));
    await store.record(snapshot());
    await createSqliteProfileStore().deleteProfileRows('p-gone');
    expect((await store.list(conversation)).map((tab) => tab.profileId)).toEqual(['default']);
  });
});
