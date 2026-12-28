import type { BrowserTabOwner, BrowserTabSnapshot, BrowserTabUse } from '@overdeck/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { ServerTab } from '../host-types.js';
import { UNKNOWN_OWNER_WORK, type OwnerWork } from '../owner-work.js';
import { createTabReclaim, SCREEN_RETURN_MS, type TabReclaimDeps } from '../tab-reclaim.js';

// PAN-7711 D-3 to D-9: the queue that keeps the tab limit and closes tabs of finished work.

const HOUR = 60 * 60_000;
const START = Date.parse('2026-12-20T00:00:00.000Z');

/** A host of tabs with a clock; every tab is an unloaded tab of finished work unless the test says otherwise. */
function setup(over: Partial<TabReclaimDeps> & { maxTabs?: TabReclaimDeps['maxTabs'] } = {}) {
  let now = START;
  const listed: BrowserTabSnapshot[] = [];
  const work = new Map<string, OwnerWork>();
  const use = new Map<string, BrowserTabUse>();
  const rows = new Map<string, string>();
  const warnings: string[] = [];
  const tabs = new Map<string, ServerTab>();
  const deps: TabReclaimDeps = {
    tabs,
    openTabs: {
      useOf: (tabId) => use.get(tabId) ?? null,
      inspect: async (tab) => use.get(tab.tabId) ?? null,
      workOf: async () => (tab) => work.get(tab.tabId) ?? UNKNOWN_OWNER_WORK,
    },
    listTabs: async () => [...listed],
    maxTabs: () => 3,
    closedTabs: {
      record: vi.fn(async (tab: BrowserTabSnapshot) => {
        rows.set(`row-${tab.tabId}`, tab.tabId);
        return `row-${tab.tabId}`;
      }),
      remove: vi.fn(async (id: string) => rows.delete(id)),
    },
    closeTab: async (tab) => {
      listed.splice(listed.findIndex((item) => item.tabId === tab.tabId), 1);
      tabs.delete(tab.tabId);
    },
    now: () => now,
    warn: (message) => void warnings.push(message),
    ...over,
  };
  const reclaim = createTabReclaim(deps);
  return {
    deps, reclaim, work, use, rows, warnings, tabs, listed,
    ids: () => listed.map((tab) => tab.tabId),
    advance: (ms: number) => void (now += ms),
    add: (tabId: string, options: { live?: boolean; finishedAt?: number | null; openedAt?: number; owner?: BrowserTabOwner } = {}) => {
      listed.push({
        tabId, owner: options.owner ?? { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default', executionHost: { kind: 'local' },
        navStatus: { _tag: 'Success', url: `https://${tabId}.test/secret`, title: `Title of ${tabId}` },
        lifecycle: options.live ? { _tag: 'Live' } : { _tag: 'Unloaded', reason: 'restored' },
        canGoBack: false, canGoForward: false, viewport: { width: 1280, height: 800 }, hidden: false, agent: null,
        createdAt: new Date(options.openedAt ?? START - 100 * HOUR + listed.length).toISOString(), updatedAt: new Date(now).toISOString(),
      });
      if (options.finishedAt !== null) work.set(tabId, { work: 'finished', finishedAt: options.finishedAt ?? START - 50 * HOUR, title: null });
      if (options.live) tabs.set(tabId, { tabId } as ServerTab);
    },
  };
}

describe('making room at the tab limit (PAN-7711)', () => {
  it('closes nothing below the limit', async () => {
    const h = setup();
    h.advance(SCREEN_RETURN_MS);
    h.add('a');
    h.add('b');
    expect(await h.reclaim.atLimit()).toBe(false);
    expect(h.ids()).toEqual(['a', 'b']);
  });

  it('closes the oldest unloaded tab of finished work and keeps its address first', async () => {
    const h = setup();
    h.advance(SCREEN_RETURN_MS);
    h.add('newer', { openedAt: START - HOUR });
    h.add('older', { openedAt: START - 2 * HOUR });
    h.add('open', { finishedAt: null, openedAt: START - 3 * HOUR });
    expect(await h.reclaim.atLimit()).toBe(false);
    expect(h.ids()).toEqual(['newer', 'open']);
    expect([...h.rows.values()]).toEqual(['older']);
  });

  it.each([
    ['a live tab', { live: true }, undefined],
    ['a tab in use', {}, 'loading' as const],
    ['a tab of open work', { finishedAt: null }, undefined],
  ])('never closes %s to make room', async (_name, options, use) => {
    const h = setup({ maxTabs: () => 1 });
    h.advance(SCREEN_RETURN_MS);
    h.add('a', options);
    if (use) h.use.set('a', use);
    expect(await h.reclaim.atLimit()).toBe(true);
    expect(h.ids()).toEqual(['a']);
  });

  it('closes as many as are missing after the limit was lowered, or none when that is not enough', async () => {
    const h = setup({ maxTabs: () => 2 });
    h.advance(SCREEN_RETURN_MS);
    for (const id of ['a', 'b', 'c', 'd']) h.add(id);
    expect(await h.reclaim.atLimit()).toBe(false);
    expect(h.ids()).toEqual(['d']);
    const none = setup({ maxTabs: () => 2 });
    none.advance(SCREEN_RETURN_MS);
    none.add('a');
    for (const id of ['b', 'c', 'd']) none.add(id, { finishedAt: null });
    expect(await none.reclaim.atLimit()).toBe(true);
    expect(none.ids()).toHaveLength(4);
  });

  it('closes nothing in the first 2 minutes of the host', async () => {
    const h = setup({ maxTabs: () => 1 });
    h.add('a');
    h.advance(SCREEN_RETURN_MS - 1);
    expect(await h.reclaim.atLimit()).toBe(true);
    h.advance(1);
    expect(await h.reclaim.atLimit()).toBe(false);
  });

  it.each([
    ['lost its viewer', (h: ReturnType<typeof setup>) => h.reclaim.onViewersChanged({ tabId: 'a', closing: false })],
    ['lost its page on a screen', (h: ReturnType<typeof setup>) => h.reclaim.onTabGone({ tabId: 'a', viewers: 1 }, false)],
    ['left the desktop app', (h: ReturnType<typeof setup>) => h.reclaim.onTabGone({ tabId: 'a', viewers: 0, render: 'desktop' }, false)],
  ])('keeps a tab for 2 minutes after it %s', async (_name, leave) => {
    const h = setup({ maxTabs: () => 1 });
    h.add('a');
    h.advance(HOUR);
    leave(h);
    h.advance(SCREEN_RETURN_MS - 1);
    expect(await h.reclaim.atLimit()).toBe(true);
    h.advance(1);
    expect(await h.reclaim.atLimit()).toBe(false);
  });

  it('gives one place to one of two opens at the same time, and gives a place back once', async () => {
    const h = setup();
    h.advance(SCREEN_RETURN_MS);
    h.add('a');
    h.add('b', { finishedAt: null });
    h.add('c', { finishedAt: null });
    const [first, second] = await Promise.all([h.reclaim.reserve(), h.reclaim.reserve()]);
    expect(first).toBeTypeOf('function');
    expect(second).toBeNull();
    first!();
    first!();
    expect(await h.reclaim.reserve()).toBeTypeOf('function');
    expect(await h.reclaim.reserve()).toBeNull();
  });

  it('keeps a tab that comes into use, loads another page or goes away while its address is written', async () => {
    const changes: Array<(h: ReturnType<typeof setup>) => void> = [
      (h) => void h.use.set('a', 'screen'),
      (h) => void (h.listed[0] = { ...h.listed[0]!, navStatus: { _tag: 'Success', url: 'https://other.test/', title: '' } }),
      (h) => void h.tabs.set('a', { tabId: 'a' } as ServerTab),
      (h) => void (h.listed[0] = { ...h.listed[0]!, lifecycle: { _tag: 'Unavailable', reason: 'x', message: 'x' } as never }),
    ];
    for (const change of changes) {
      const closeTab = vi.fn(async () => {});
      const h: ReturnType<typeof setup> = setup({ maxTabs: () => 1, closeTab });
      vi.mocked(h.deps.closedTabs!.record).mockImplementation(async () => {
        h.rows.set('row-a', 'a');
        change(h);
        return 'row-a';
      });
      h.advance(SCREEN_RETURN_MS);
      h.add('a');
      expect(await h.reclaim.atLimit()).toBe(true);
      expect(closeTab).not.toHaveBeenCalled();
      expect(h.rows.size).toBe(0);
    }
  });

  it('tries the next tab when the address of one cannot be written, and logs no address and no title', async () => {
    const h = setup();
    vi.mocked(h.deps.closedTabs!.record).mockRejectedValueOnce(new TypeError('disk full at https://a.test/secret'));
    h.advance(SCREEN_RETURN_MS);
    for (const id of ['a', 'b', 'c']) h.add(id);
    expect(await h.reclaim.atLimit()).toBe(false);
    expect(h.ids()).toEqual(['a', 'c']);
    expect(h.warnings).toEqual(['[browser] closing of tab a failed: TypeError']);
  });

  it('closes nothing without a store for the addresses', async () => {
    const h = setup({ maxTabs: () => 1, closedTabs: undefined });
    h.advance(SCREEN_RETURN_MS);
    h.add('a');
    expect(await h.reclaim.atLimit()).toBe(true);
    expect(h.ids()).toEqual(['a']);
  });

  it('works on after a failed read of the tabs', async () => {
    const h = setup({ listTabs: vi.fn(async (): Promise<BrowserTabSnapshot[]> => []).mockRejectedValueOnce(new Error('gone')) });
    await expect(h.reclaim.reserve()).rejects.toThrow('gone');
    expect(await h.reclaim.atLimit()).toBe(false);
  });
});
