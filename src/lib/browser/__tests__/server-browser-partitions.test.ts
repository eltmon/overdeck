import type { BrowserTabOwner } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PARTITION_IDLE_CLOSE_MS } from '../partition-lifecycle.js';
import { PERMISSION_BINDING } from '../permission-shim.js';
import { BrowserProfileNotFoundError, BrowserRequestNotPendingError } from '../server-browser.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { hostHarness, memorySitePermissions, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6044 WI-5: one partition per profile, D-4 close semantics, idle and incognito closes.

const issue: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };

afterEach(async () => {
  vi.useRealTimers();
  await stopServerBrowser();
});

const openIn = async (harness: HostHarness, profileId: string | undefined, owner: BrowserTabOwner = issue) =>
  Effect.runPromise(
    (await harness.host()).openTab({ owner, url: 'https://a.test', ...(profileId === undefined ? {} : { profileId }) }),
  );
const lifecycleOf = async (harness: HostHarness, tabId: string) =>
  (await Effect.runPromise((await harness.host()).getTab(tabId))).lifecycle;
const closeUnasked = async (harness: HostHarness, profileId: string) => {
  const context = profileId === 'default' ? harness.context : harness.contexts.get(profileId)!;
  await context.close();
  harness.contextsOptions()!.onContextClose!(context as unknown as BrowserContext);
  await settle();
};

describe('browser partitions in the host (PAN-6044, D-3/D-4)', () => {
  it('an unexpected close of a non-default partition unloads only its tabs and keeps the engine', async () => {
    const harness = hostHarness();
    const work = await openIn(harness, 'p-1');
    const home = await openIn(harness, 'default');
    expect(work.profileId).toBe('p-1');
    await settle();

    await closeUnasked(harness, 'p-1');

    expect(await lifecycleOf(harness, work.tabId)).toEqual({ _tag: 'Unloaded', reason: 'restored' });
    expect(await lifecycleOf(harness, home.tabId)).toEqual({ _tag: 'Live' });
    expect(harness.createContexts).toHaveBeenCalledTimes(1);

    // The tab relaunches its own partition on next use, in the same engine.
    await Effect.runPromise((await harness.host()).loadTab(work.tabId));
    expect(await lifecycleOf(harness, work.tabId)).toEqual({ _tag: 'Live' });
    expect(harness.contextOpens.get('p-1')).toBe(2);
    expect(harness.createContexts).toHaveBeenCalledTimes(1);
  });

  it('an unexpected close of the default partition is still an engine loss', async () => {
    const harness = hostHarness();
    const home = await openIn(harness, 'default');
    const work = await openIn(harness, 'p-1');
    await settle();

    await closeUnasked(harness, 'default');

    expect(await lifecycleOf(harness, home.tabId)).toEqual({ _tag: 'Unloaded', reason: 'restored' });
    // The lost engine's other partitions are closed with it.
    expect(harness.contexts.get('p-1')!.closed).toBe(true);
    await settle();
    expect(await lifecycleOf(harness, work.tabId)).toEqual({ _tag: 'Unloaded', reason: 'restored' });
    await Effect.runPromise((await harness.host()).loadTab(home.tabId));
    expect(harness.createContexts).toHaveBeenCalledTimes(2);
  });

  it('restartPartition unloads the live tabs of that partition and returns their count', async () => {
    const harness = hostHarness();
    const a = await openIn(harness, 'p-1');
    const b = await openIn(harness, 'p-1');
    const home = await openIn(harness, 'default');
    await settle();

    expect(await Effect.runPromise((await harness.host()).restartPartition('p-1'))).toBe(2);
    await settle();
    for (const tab of [a, b]) expect(await lifecycleOf(harness, tab.tabId)).toEqual({ _tag: 'Unloaded', reason: 'restored' });
    expect(await lifecycleOf(harness, home.tabId)).toEqual({ _tag: 'Live' });
    expect(harness.createContexts).toHaveBeenCalledTimes(1);
  });

  it('closes a non-default partition 60 s after its last live tab goes, not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = hostHarness();
    const work = await openIn(harness, 'p-1');
    await settle();
    await Effect.runPromise((await harness.host()).closeTab(work.tabId));
    await settle();

    await vi.advanceTimersByTimeAsync(PARTITION_IDLE_CLOSE_MS - 1);
    expect(harness.contexts.get('p-1')!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.contexts.get('p-1')!.closed).toBe(true);
    expect(harness.context.closed).toBe(false);
  });

  it('unloads (never closes) tabs when the context reports closed turns after its pages', async () => {
    const harness = hostHarness();
    const a = await openIn(harness, 'p-1');
    await settle();
    harness.contexts.get('p-1')!.closeGapMs = 20;
    await Effect.runPromise((await harness.host()).restartPartition('p-1'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    await settle();
    expect(await lifecycleOf(harness, a.tabId)).toEqual({ _tag: 'Unloaded', reason: 'restored' });
  });

  it('idle-closes a partition opened without a tab', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = hostHarness();
    await openIn(harness, 'default');
    await Effect.runPromise((await harness.host()).partitionContext('p-1'));
    await vi.advanceTimersByTimeAsync(PARTITION_IDLE_CLOSE_MS - 1);
    expect(harness.contexts.get('p-1')!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.contexts.get('p-1')!.closed).toBe(true);
  });

  it('never idle-closes a partition while a page is being created in it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = hostHarness();
    await openIn(harness, 'default');
    await Effect.runPromise((await harness.host()).partitionContext('p-1'));
    const context = harness.contexts.get('p-1')!;
    const gate = Promise.withResolvers<void>();
    context.gate = gate.promise;
    const opening = openIn(harness, 'p-1');
    await vi.advanceTimersByTimeAsync(PARTITION_IDLE_CLOSE_MS + 1);
    expect(context.closed).toBe(false);
    gate.resolve();
    const opened = await opening;
    await settle();
    expect(await lifecycleOf(harness, opened.tabId)).toEqual({ _tag: 'Live' });
    await vi.advanceTimersByTimeAsync(PARTITION_IDLE_CLOSE_MS * 2);
    expect(context.closed).toBe(false);
  });

  it('a tab opened in the partition before 60 s cancels the idle close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = hostHarness();
    const first = await openIn(harness, 'p-1');
    await settle();
    await Effect.runPromise((await harness.host()).closeTab(first.tabId));
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await openIn(harness, 'p-1');
    await settle();
    await vi.advanceTimersByTimeAsync(PARTITION_IDLE_CLOSE_MS);
    expect(harness.contexts.get('p-1')!.closed).toBe(false);
  });

  it('never stores an incognito tab and closes the incognito context after its last tab', async () => {
    const insert = vi.fn(async () => {});
    const harness = hostHarness({ deps: { store: { ...EMPTY_TAB_STORE, insert } } });
    const one = await openIn(harness, 'incognito');
    const two = await openIn(harness, 'incognito');
    await openIn(harness, 'default');
    await settle();
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.calls[0]![0]).toMatchObject({ profileId: 'default' });

    const host = await harness.host();
    await Effect.runPromise(host.closeTab(one.tabId));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await settle();
    expect(harness.contexts.get('incognito')!.closed).toBe(false);

    await Effect.runPromise(host.closeTab(two.tabId));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await settle();
    expect(harness.contexts.get('incognito')!.closed).toBe(true);
    expect(harness.context.closed).toBe(false);
  });

  it('resolves the profile of a tab opened without profileId from the normalized owner', async () => {
    const resolveProfile = vi.fn(async () => 'p-resolved');
    const harness = hostHarness({ deps: { resolveProfile } });
    const opened = await openIn(harness, undefined, { kind: 'issue', issueId: 'pan-7' });
    expect(resolveProfile).toHaveBeenCalledExactlyOnceWith({ kind: 'issue', issueId: 'PAN-7' });
    expect(opened.profileId).toBe('p-resolved');
  });

  it('fails with BrowserProfileNotFoundError for an unknown explicit profile', async () => {
    const resolveProfile = vi.fn(async () => 'default');
    const harness = hostHarness({ deps: { resolveProfile, profileExists: async (id) => id === 'default' } });
    const error = await Effect.runPromise(
      Effect.flip((await harness.host()).openTab({ owner: issue, profileId: 'p-missing' })),
    );
    expect(error).toBeInstanceOf(BrowserProfileNotFoundError);
    expect(error.message).toBe('No browser profile with id "p-missing" exists.');
    expect(resolveProfile).not.toHaveBeenCalled();
    expect((await Effect.runPromise((await harness.host()).listTabs({ includeHidden: true }))).tabs).toEqual([]);
  });

  it('gates a cold partition launch under CPU pressure unless forced', async () => {
    let saturated = false;
    const harness = hostHarness({ engine: { cpuPressure: async () => ({ saturated }) } });
    await openIn(harness, 'default');
    saturated = true;
    // A warm partition is never gated.
    await openIn(harness, 'default');
    const refused = await Effect.runPromise(
      Effect.flip((await harness.host()).openTab({ owner: issue, profileId: 'p-1' })),
    );
    expect(refused).toMatchObject({ _tag: 'BrowserUnavailableError', reason: 'resource_pressure' });
    const forced = await Effect.runPromise((await harness.host()).openTab({ owner: issue, profileId: 'p-1', force: true }));
    expect(forced.profileId).toBe('p-1');
  });

  it('lists and closes the tabs of one profile', async () => {
    const harness = hostHarness();
    await openIn(harness, 'p-1');
    await openIn(harness, 'p-1');
    const home = await openIn(harness, 'default');
    const host = await harness.host();
    expect((await Effect.runPromise(host.tabsForProfile('p-1'))).length).toBe(2);
    expect(await Effect.runPromise(host.closeProfileTabs('p-1'))).toBe(2);
    await settle();
    expect((await Effect.runPromise(host.listTabs({ includeHidden: true }))).tabs.map((tab) => tab.tabId)).toEqual([home.tabId]);
  });

  it('publishes siteState and sets and clears the snapshot fields', async () => {
    const harness = hostHarness();
    const tab = await openIn(harness, 'default');
    const host = await harness.host();
    const request = {
      requestId: 'r-1', origin: 'https://a.test', permission: 'camera' as const,
      requestedAt: '2026-12-05T00:00:00.000Z', platformNote: null,
    };
    const set = await Effect.runPromise(host.setSiteState({ tabId: tab.tabId, permissionRequest: request }));
    expect(set.permissionRequest).toEqual(request);
    expect(set.certificateError).toBeUndefined();
    const cleared = await Effect.runPromise(host.setSiteState({ tabId: tab.tabId, permissionRequest: null }));
    expect(cleared).not.toHaveProperty('permissionRequest');
  });

  it('applies remembered permissions when a partition context opens (§5.9)', async () => {
    const sitePermissions = memorySitePermissions();
    await sitePermissions.setPermission('p-1', 'https://meet.test', 'camera', 'allow');
    const harness = hostHarness({ deps: { sitePermissions } });
    await openIn(harness, 'p-1');
    expect(harness.contexts.get('p-1')!.grants).toEqual([
      'clear',
      { permissions: ['clipboard-write'] },
      { permissions: ['camera'], origin: 'https://meet.test' },
    ]);
  });

  it('answers a pending permission request through the tab guards and grants it', async () => {
    const sitePermissions = memorySitePermissions();
    const harness = hostHarness({ deps: { sitePermissions } });
    const tab = await openIn(harness, 'p-1');
    const page = harness.contexts.get('p-1')!.pagesOpened[0]!;
    page.load('https://meet.test/room');
    await settle();
    const cdp = harness.contexts.get('p-1')!.cdps.get(page)!;
    cdp.emit('Runtime.bindingCalled', {
      name: PERMISSION_BINDING,
      payload: JSON.stringify({ id: 'w1', permission: 'camera' }),
      executionContextId: 4,
    });
    await settle();
    const host = await harness.host();
    const pending = (await Effect.runPromise(host.getTab(tab.tabId))).permissionRequest!;
    expect(pending).toMatchObject({ origin: 'https://meet.test', permission: 'camera' });

    const missing = await Effect.runPromise(Effect.flip(host.answerPermission(tab.tabId, 'nope', 'allow', true)));
    expect(missing).toBeInstanceOf(BrowserRequestNotPendingError);

    const answered = await Effect.runPromise(host.answerPermission(tab.tabId, pending.requestId, 'allow', true));
    expect(answered.permissionRequest).toBeUndefined();
    expect(sitePermissions.rows.get('p-1|https://meet.test|camera')).toBe('allow');
    expect(harness.contexts.get('p-1')!.grants.at(-1)).toEqual({ permissions: ['camera'], origin: 'https://meet.test' });
  });
});

// PAN-6047 WI-9c: partitions keyed by (profile, execution host).
describe('linked partitions in the host (PAN-6047)', () => {
  const FLY = { kind: 'linked', environmentId: 'env-fly', label: 'fly-box' } as const;
  const linkedHarness = () =>
    hostHarness({
      deps: {
        validateExecutionHost: (host) => (host.kind === 'linked' ? FLY : host),
        resolveExecutionHost: (owner) => (owner.kind === 'conversation' && owner.name.startsWith('@env-fly/') ? FLY : { kind: 'local' }),
        conversationExists: () => true,
      },
    });

  it('runs a local and a linked tab of one profile in two contexts, and closing the profile closes both', async () => {
    const harness = linkedHarness();
    const host = await harness.host();
    const local = await Effect.runPromise(host.openTab({ owner: issue, profileId: 'p-1', url: 'https://a.test' }));
    const linked = await Effect.runPromise(host.openTab({ owner: issue, profileId: 'p-1', url: 'https://a.test', executionHost: FLY }));
    expect(local.executionHost).toEqual({ kind: 'local' });
    expect(linked.executionHost).toEqual(FLY);
    const localContext = harness.contexts.get('p-1');
    const linkedContext = harness.contexts.get('p-1@env-fly');
    expect(localContext).toBeDefined();
    expect(linkedContext).toBeDefined();
    expect(linkedContext).not.toBe(localContext);
    await settle();

    await Effect.runPromise(host.restartPartition('p-1'));
    expect(localContext!.closed).toBe(true);
    expect(linkedContext!.closed).toBe(true);
  });

  it("uses the owner's default host and keeps the default profile's linked partition apart from the engine", async () => {
    const harness = linkedHarness();
    const host = await harness.host();
    const linked = await Effect.runPromise(host.openTab({ owner: { kind: 'conversation', name: '@env-fly/fix' }, url: 'https://a.test' }));
    expect(linked.executionHost).toEqual(FLY);
    const home = await openIn(harness, 'default');
    await settle();
    // An unexpected close of the linked default partition unloads only its tabs.
    const linkedDefault = harness.contexts.get('default@env-fly')!;
    await linkedDefault.close();
    harness.contextsOptions()!.onContextClose!(linkedDefault as unknown as BrowserContext);
    await settle();
    expect(await lifecycleOf(harness, linked.tabId)).toEqual({ _tag: 'Unloaded', reason: 'restored' });
    expect(await lifecycleOf(harness, home.tabId)).toEqual({ _tag: 'Live' });
    expect(harness.createContexts).toHaveBeenCalledTimes(1);
    // Loading it again opens the linked partition, not the local one.
    await Effect.runPromise(host.loadTab(linked.tabId));
    expect(harness.contextOpens.get('default@env-fly')).toBe(2);
  });

  it('refuses an explicit linked host without a validator as machine_not_found', async () => {
    const harness = hostHarness();
    const failed = await Effect.runPromise(
      Effect.flip((await harness.host()).openTab({ owner: issue, url: 'https://a.test', executionHost: FLY })),
    );
    expect(failed).toMatchObject({ _tag: 'BrowserExecutionHostError', reason: 'machine_not_found' });
  });
});
