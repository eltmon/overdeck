import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { createHistoryRecorder, createSqliteHistoryStore, type HistoryPageVisit } from '../history-store.js';
import { createOwnerProject } from '../owner-project.js';
import { createSqliteProfileStore } from '../profile-store.js';
import { hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6039 (WI-12, D-7, §6.4): browser history in overdeck.db and the visits that reach it.

const originalHome = process.env.OVERDECK_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6039-history-'));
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

const visit = (url: string, over: Partial<{ projectKey: string | null; profileId: string; title: string }> = {}) => ({
  projectKey: 'overdeck',
  profileId: 'default',
  url,
  title: '',
  ...over,
});

describe('history store', () => {
  it('counts a revisit on one entry and keeps projects and profiles apart', async () => {
    let clock = 1_000;
    const store = createSqliteHistoryStore({ now: () => clock });
    await store.record(visit('https://a.test/', { title: 'A' }));
    clock = 2_000;
    await store.record(visit('https://a.test/'));
    await store.record(visit('https://a.test/', { projectKey: 'other' }));
    await store.record(visit('https://a.test/', { profileId: 'p-2' }));
    await store.record(visit('https://a.test/', { projectKey: null }));
    // Both entries were last visited at 2 000; compare them by profile, not by list order.
    const mine = [...(await store.list({ project: 'overdeck' })).entries].sort((left, right) => left.profileId.localeCompare(right.profileId));
    expect(mine).toEqual([
      expect.objectContaining({ url: 'https://a.test/', title: 'A', visitCount: 2, profileId: 'default', lastVisitedAt: new Date(2_000).toISOString() }),
      expect.objectContaining({ url: 'https://a.test/', profileId: 'p-2', visitCount: 1 }),
    ]);
    expect((await store.list()).entries).toHaveLength(4);
  });

  it('updates only the title for a title-only record', async () => {
    const store = createSqliteHistoryStore();
    await store.record(visit('https://a.test/'));
    await store.record(visit('https://a.test/', { title: 'Later title' }), { titleOnly: true });
    await store.record(visit('https://never.test/', { title: 'x' }), { titleOnly: true });
    expect((await store.list()).entries).toEqual([expect.objectContaining({ title: 'Later title', visitCount: 1 })]);
  });

  it('searches the URL and the title and orders by visits, then recency, with paging', async () => {
    let clock = 0;
    const store = createSqliteHistoryStore({ now: () => ++clock });
    await store.record(visit('https://shop.test/a'));
    await store.record(visit('https://b.test/', { title: 'My shop' }));
    await store.record(visit('https://b.test/', { title: 'My shop' }));
    await store.record(visit('https://c.test/', { title: 'other' }));
    const frequent = await store.list({ q: 'SHOP', order: 'frequent' });
    expect(frequent.entries.map((entry) => entry.url)).toEqual(['https://b.test/', 'https://shop.test/a']);
    const first = await store.list({ limit: 2 });
    expect(first.entries.map((entry) => entry.url)).toEqual(['https://c.test/', 'https://b.test/']);
    expect(first.nextCursor).toBe('2');
    const second = await store.list({ limit: 2, cursor: first.nextCursor! });
    expect(second).toEqual({ entries: [expect.objectContaining({ url: 'https://shop.test/a' })], nextCursor: null });
    expect((await store.list({ q: '100%_' })).entries).toEqual([]);
  });

  it('removes and restores an entry, and clears a project', async () => {
    const store = createSqliteHistoryStore();
    await store.record(visit('https://a.test/'));
    await store.record(visit('https://b.test/', { projectKey: 'other' }));
    const [entry] = (await store.list({ project: 'overdeck' })).entries;
    expect(await store.remove(entry!.entryId)).toEqual(entry);
    expect(await store.remove(entry!.entryId)).toBeNull();
    expect(await store.restore(entry!)).toEqual(entry);
    expect((await store.list({ project: 'overdeck' })).entries).toEqual([entry]);
    expect(await store.clear('other')).toBe(1);
    expect(await store.clear()).toBe(1);
  });

  it('deletes the oldest rows past the cap', async () => {
    let clock = 0;
    const store = createSqliteHistoryStore({ now: () => ++clock, maxRows: 5, pruneRows: 2 });
    for (let index = 0; index < 6; index++) await store.record(visit(`https://site-${index}.test/`));
    expect((await store.list()).entries.map((entry) => entry.url).sort()).toEqual(
      ['https://site-2.test/', 'https://site-3.test/', 'https://site-4.test/', 'https://site-5.test/'].sort(),
    );
  });

  it("deletes a deleted profile's history", async () => {
    const store = createSqliteHistoryStore();
    await store.record(visit('https://a.test/', { profileId: 'p-gone' }));
    await store.record(visit('https://b.test/'));
    await createSqliteProfileStore().deleteProfileRows('p-gone');
    expect((await store.list()).entries.map((entry) => entry.profileId)).toEqual(['default']);
    expect(getOverdeckDatabase().prepare('SELECT count(*) AS count FROM browser_history').get()).toEqual({ count: 1 });
  });
});

describe('history recorder', () => {
  it('skips the incognito profile and records the owner project otherwise', async () => {
    const store = createSqliteHistoryStore();
    const record = createHistoryRecorder({ store, projectForOwner: async () => 'overdeck', isEphemeral: async () => false });
    await record({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'incognito', url: 'https://a.test/', title: '' });
    expect((await store.list()).entries).toEqual([]);
    await record({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default', url: 'https://a.test/', title: '' });
    expect((await store.list({ project: 'overdeck' })).entries).toHaveLength(1);
  });

  it('caches the owner project for 60 s', async () => {
    let clock = 0;
    const forIssue = vi.fn(async () => 'overdeck');
    const projectFor = createOwnerProject({ forIssue, forConversation: async () => null, now: () => clock });
    await projectFor({ kind: 'issue', issueId: 'PAN-1' });
    await projectFor({ kind: 'issue', issueId: 'pan-1' });
    clock = 60_000;
    await projectFor({ kind: 'issue', issueId: 'PAN-1' });
    expect(forIssue).toHaveBeenCalledTimes(2);
    expect(await projectFor({ kind: 'floating', group: 'g' })).toBeNull();
  });
});

describe('tab history feature', () => {
  it('records a loaded http(s) page once per URL, and a later title as a title update', async () => {
    const visits: HistoryPageVisit[] = [];
    const harness = hostHarness({ deps: { recordVisit: async (entry) => void visits.push(entry) } });
    const host = await harness.host();
    await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
    const page = harness.context.pagesOpened.at(-1)!;
    page.load('https://a.test/', '');
    await settle();
    page.load('https://a.test/', 'A');
    await settle();
    page.load('https://a.test/', 'A');
    await settle();
    page.load('https://b.test/', 'B');
    await settle();
    expect(visits.map(({ url, title, titleOnly }) => ({ url, title, titleOnly }))).toEqual([
      { url: 'https://a.test/', title: '', titleOnly: undefined },
      { url: 'https://a.test/', title: 'A', titleOnly: true },
      { url: 'https://b.test/', title: 'B', titleOnly: undefined },
    ]);
    expect(visits[0]).toMatchObject({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default' });
  });

  it('records nothing for a hidden tab', async () => {
    const visits: HistoryPageVisit[] = [];
    const harness = hostHarness({ deps: { recordVisit: async (entry) => void visits.push(entry) } });
    const host = await harness.host();
    await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/', hidden: true }));
    harness.context.pagesOpened.at(-1)!.load('https://a.test/', 'A');
    await settle();
    expect(visits).toEqual([]);
  });
});
