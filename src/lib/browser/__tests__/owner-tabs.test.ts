import type { BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ViewerOutput } from '../host-types.js';
import { OWNER_TABS_DEBOUNCE_MS, watchOwnerTabs, type OwnerTabsOutput } from '../owner-tabs.js';
import * as TabManager from '../tab-manager.js';
import { hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6039 (WI-7, D-3, D-18): the owner's tabs reach a viewer as `tabs` outputs.

afterEach(async () => {
  vi.useRealTimers();
  await stopServerBrowser();
});

/** Lets the manager's event fiber run; setImmediate is not faked. */
const drainEvents = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function watched(owner: BrowserTabOwner) {
  const manager = await Effect.runPromise(TabManager.make);
  const shown = await Effect.runPromise(manager.open({ owner }));
  const outputs: OwnerTabsOutput[] = [];
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(watchOwnerTabs(manager, shown.tabId, (output) => void outputs.push(output)).pipe(Scope.provide(scope)));
  return { manager, shown, outputs, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe('owner tabs (PAN-6039 WI-7)', () => {
  it("sends a viewer the owner's visible tabs in open order on attach", async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const owner = { kind: 'issue', issueId: 'PAN-1' } as const;
    const first = await Effect.runPromise(host.openTab({ owner }));
    await Effect.runPromise(host.openTab({ owner, hidden: true }));
    const third = await Effect.runPromise(host.openTab({ owner }));
    await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-2' } }));
    await settle();
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: first.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    await settle();
    const outputs: ViewerOutput[] = await Effect.runPromise(Queue.clear(viewer.output));
    const tabs = outputs.find((output): output is OwnerTabsOutput => output.type === 'tabs');
    expect(tabs?.tabs.map((tab) => tab.tabId)).toEqual([first.tabId, third.tabId]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it('sends one tabs output 100 ms after a burst of owner events', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { manager, outputs, close } = await watched({ kind: 'issue', issueId: 'PAN-1' });
    expect(outputs).toHaveLength(1);
    const opened = await Effect.runPromise(manager.open({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
    await drainEvents();
    await Effect.runPromise(
      manager.reportStatus({
        tabId: opened.tabId,
        navStatus: { _tag: 'Success', url: 'https://a.test/', title: 'A' },
        canGoBack: false,
        canGoForward: false,
      }),
    );
    // Another owner's tab does not count.
    await Effect.runPromise(manager.open({ owner: { kind: 'issue', issueId: 'PAN-2' } }));
    await drainEvents();
    await vi.advanceTimersByTimeAsync(OWNER_TABS_DEBOUNCE_MS - 1);
    expect(outputs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await drainEvents();
    expect(outputs).toHaveLength(2);
    expect(outputs[1]!.tabs.map((tab) => tab.tabId)).toContain(opened.tabId);
    expect(outputs[1]!.tabs.find((tab) => tab.tabId === opened.tabId)?.navStatus).toMatchObject({ _tag: 'Success' });
    await vi.advanceTimersByTimeAsync(OWNER_TABS_DEBOUNCE_MS * 5);
    expect(outputs).toHaveLength(2);
    await close();
  });

  it("lists exactly a floating tab's group, and a group-less floating tab alone", async () => {
    const grouped = await watched({ kind: 'floating', group: 'g1' });
    const second = await Effect.runPromise(grouped.manager.open({ owner: { kind: 'floating', group: 'g1' } }));
    await Effect.runPromise(grouped.manager.open({ owner: { kind: 'floating', group: 'g2' } }));
    await Effect.runPromise(grouped.manager.open({ owner: { kind: 'floating' } }));
    await grouped.close();
    const again: OwnerTabsOutput[] = [];
    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(watchOwnerTabs(grouped.manager, grouped.shown.tabId, (output) => void again.push(output)).pipe(Scope.provide(scope)));
    expect(again[0]!.tabs.map((tab) => tab.tabId)).toEqual([grouped.shown.tabId, second.tabId]);
    await Effect.runPromise(Scope.close(scope, Exit.void));

    const alone = await watched({ kind: 'floating' });
    await Effect.runPromise(alone.manager.open({ owner: { kind: 'floating' } }));
    await alone.close();
    expect(alone.outputs[0]!.tabs.map((tab) => tab.tabId)).toEqual([alone.shown.tabId]);
  });
});
