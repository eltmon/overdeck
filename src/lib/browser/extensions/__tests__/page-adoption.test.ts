import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { adoptExtensionPage, isAdoptableUrl, type AdoptionInternals, type PageAdopterDeps } from '../page-adoption.js';

// PAN-6048 WI-11: pages an extension opens become tabs (§5.9, D-16).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';

function fakePage(url: string, opener: unknown = null) {
  return {
    url: () => url,
    isClosed: () => false,
    opener: async () => opener,
    close: vi.fn(async () => undefined),
  };
}

function fakeHost(options: { atLimit?: boolean } = {}) {
  const lastPage = fakePage('https://last.test/');
  const tabs = new Map<string, unknown>([['t1', { tabId: 't1', owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default', page: lastPage }]]);
  const opened: unknown[] = [];
  const blocked: unknown[] = [];
  const internals = {
    tabs,
    manager: {
      open: (input: unknown) => {
        opened.push(input);
        return Effect.succeed({ tabId: 'new-tab' } as unknown as BrowserTabSnapshot);
      },
      popupBlocked: (input: unknown) => {
        blocked.push(input);
        return Effect.void;
      },
      close: () => Effect.void,
    },
    createTab: vi.fn(async () => ({}) as never),
    persistNewTab: vi.fn(),
    atTabLimit: async () => options.atLimit === true,
    warn: vi.fn(),
  } as unknown as AdoptionInternals;
  return { internals, tabs, opened, blocked, lastPage };
}

function deps(host: ReturnType<typeof fakeHost>, overrides: Partial<PageAdopterDeps> = {}): PageAdopterDeps {
  return {
    profileId: 'default',
    internals: () => host.internals,
    hostCreationsSettled: async () => undefined,
    internalCreation: async () => undefined,
    isInternal: () => false,
    lastActivatedTabId: () => 't1',
    isRunningExtension: (extensionId) => extensionId === A,
    ...overrides,
  };
}

describe('adoptExtensionPage (D-16)', () => {
  it("adopts an unowned page without an opener as a tab of the last-activated tab's owner", async () => {
    const host = fakeHost();
    const page = fakePage('https://docs.example/');
    expect(await adoptExtensionPage(page as unknown as Page, deps(host))).toBe('adopted');
    expect(host.opened).toEqual([
      { owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default', navStatus: { _tag: 'Loading', url: 'https://docs.example/', title: '' } },
    ]);
    expect((host.opened[0] as Record<string, unknown>).openerTabId).toBeUndefined();
    expect(host.internals.createTab).toHaveBeenCalledWith({ tabId: 'new-tab' }, { adopted: page });
    expect(host.internals.persistNewTab).toHaveBeenCalledWith({ tabId: 'new-tab' }, 'https://docs.example/');
  });

  it('floats the tab when no tab was activated yet', async () => {
    const host = fakeHost();
    await adoptExtensionPage(fakePage(`chrome-extension://${A}/options.html`) as unknown as Page, deps(host, { lastActivatedTabId: () => null }));
    expect(host.opened).toEqual([{ owner: { kind: 'floating' }, profileId: 'default' }]);
  });

  it('leaves the internal side-panel helper page alone', async () => {
    const host = fakeHost();
    const helper = fakePage(`chrome-extension://${A}/manifest.json`);
    expect(await adoptExtensionPage(helper as unknown as Page, deps(host, { isInternal: (page) => page === (helper as unknown as Page) }))).toBe('skipped');
    expect(host.opened).toEqual([]);
    expect(helper.close).not.toHaveBeenCalled();
  });

  it('leaves pages a tab owns, after the host finished making it, and pages with an opener', async () => {
    const host = fakeHost();
    const page = fakePage('about:blank');
    let finish: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const adopting = adoptExtensionPage(page as unknown as Page, deps(host, { hostCreationsSettled: () => settled }));
    host.tabs.set('t2', { tabId: 't2', page });
    finish();
    expect(await adopting).toBe('skipped');
    expect(await adoptExtensionPage(fakePage('https://popup.test/', {}) as unknown as Page, deps(host))).toBe('skipped');
    expect(host.opened).toEqual([]);
  });

  it('closes the page at the tab limit and reports popupBlocked on the last-activated tab', async () => {
    const host = fakeHost({ atLimit: true });
    const page = fakePage('https://docs.example/');
    expect(await adoptExtensionPage(page as unknown as Page, deps(host))).toBe('closed');
    expect(page.close).toHaveBeenCalled();
    expect(host.blocked).toEqual([{ openerTabId: 't1', reason: 'tab_limit_reached' }]);
    expect(host.opened).toEqual([]);
  });

  it("closes another extension's page and denied schemes", async () => {
    const host = fakeHost();
    const foreign = fakePage(`chrome-extension://${'b'.repeat(32)}/x.html`);
    expect(await adoptExtensionPage(foreign as unknown as Page, deps(host))).toBe('closed');
    expect(isAdoptableUrl('file:///etc/passwd', () => true)).toBe(false);
    expect(isAdoptableUrl('about:blank', () => false)).toBe(true);
    expect(isAdoptableUrl(`chrome-extension://${A}/a.html`, (id) => id === A)).toBe(true);
  });
});

describe('createPartitionLifecycle().settled (PAN-6048)', () => {
  it('resolves at once with no page in flight, else when the last one is released', async () => {
    const { createPartitionLifecycle } = await import('../../partition-lifecycle.js');
    const lifecycle = createPartitionLifecycle({ liveTabCount: () => 1, listedTabCount: async () => 1, closePartition: async () => undefined, warn: () => undefined });
    await expect(lifecycle.settled('p-1')).resolves.toBeUndefined();
    const first = lifecycle.creating('p-1');
    const second = lifecycle.creating('p-1');
    let done = false;
    const waiting = lifecycle.settled('p-1').then(() => {
      done = true;
    });
    first();
    await Promise.resolve();
    expect(done).toBe(false);
    second();
    await waiting;
    expect(done).toBe(true);
    lifecycle.dispose();
  });
});
