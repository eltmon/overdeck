import type { BrowserStreamInput, BrowserTabEvent } from '@overdeck/contracts';
import { Effect, Exit, Layer, Queue, Scope, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TabChromeFeature } from '../host-types.js';
import { BrowserTabManager, layer as tabManagerLayer } from '../tab-manager.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-3, §6.2): the host chrome shell runs every feature's hooks and routes the chrome inputs.

const probe = vi.hoisted(() => ({
  calls: [] as string[],
  inputs: [] as { readonly viewer: string; readonly type: string }[],
  installThrows: false,
}));

vi.mock('../tab-viewport.js', async () => {
  const { Effect: E } = await import('effect');
  const feature: TabChromeFeature = {
    install: async () => {
      probe.calls.push('install');
      if (probe.installThrows) throw new Error('install broke');
    },
    onAttach: async () => void probe.calls.push('onAttach'),
    input: (_tab, viewer, message) =>
      E.sync(() => {
        probe.calls.push('input');
        probe.inputs.push({ viewer: viewer.id, type: message.type });
        return true;
      }),
    dispose: () => void probe.calls.push('dispose'),
  };
  return { feature };
});

beforeEach(() => {
  probe.calls.length = 0;
  probe.inputs.length = 0;
  probe.installThrows = false;
});

afterEach(async () => {
  await stopServerBrowser();
});

async function openTab(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  harness.context.pagesOpened.at(-1)!.load('https://a.test/', 'A');
  await settle();
  return snapshot;
}

async function attach(harness: HostHarness, tabId: string) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  await settle();
  return {
    send: async (message: BrowserStreamInput) => {
      await Effect.runPromise(viewer.input(message));
      await settle();
    },
    drain: () => Effect.runPromise(Queue.clear(viewer.output)),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const FIND: BrowserStreamInput = { type: 'find', text: 'needle', forward: true, findNext: false };
const ADJUST: BrowserStreamInput = { type: 'adjust', muted: true };

describe('host chrome shell', () => {
  it('runs install, onAttach, input and dispose in that order', async () => {
    const harness = hostHarness();
    const snapshot = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId);
    await viewer.send(FIND);
    await Effect.runPromise((await harness.host()).closeTab(snapshot.tabId));
    await settle();
    expect(probe.calls).toEqual(['install', 'onAttach', 'input', 'dispose']);
    await viewer.close();
  });

  it('warns once when a feature install fails and keeps the tab Live', async () => {
    probe.installThrows = true;
    const harness = hostHarness();
    const snapshot = await openTab(harness);
    const chromeWarnings = harness.warnings.filter((message) => message.includes('chrome'));
    expect(chromeWarnings).toEqual(['[browser] chrome feature install failed:']);
    const tab = await Effect.runPromise((await harness.host()).getTab(snapshot.tabId));
    expect(tab.lifecycle).toEqual({ _tag: 'Live' });
  });

  it('routes adjust from a watching operating viewer and drops its find', async () => {
    const harness = hostHarness();
    const snapshot = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId);
    await watcher.send(ADJUST);
    await watcher.send(FIND);
    expect(probe.inputs.map((input) => input.type)).toEqual(['adjust']);
    // The controller's find reaches the feature.
    await controller.send(FIND);
    expect(probe.inputs.map((input) => input.type)).toEqual(['adjust', 'find']);
    expect(probe.inputs[0]!.viewer).not.toBe(probe.inputs[1]!.viewer);
    await watcher.close();
    await controller.close();
  });
});

describe('BrowserTabManager.setChrome', () => {
  const withManager = <A>(body: (manager: BrowserTabManager['Service']) => Effect.Effect<A>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* body(yield* BrowserTabManager);
        }),
      ).pipe(Effect.provide(Layer.fresh(tabManagerLayer))),
    );

  it('publishes nothing for an unchanged patch and one chrome event with a higher revision for a change', async () => {
    const result = await withManager((manager) =>
      Effect.gen(function* () {
        const opened = yield* manager.open({ owner: { kind: 'issue', issueId: 'PAN-1' } });
        const before = (yield* manager.list()).revision;
        const subscription = yield* manager.subscribeEvents;
        // Defaults read as unchanged: Fill viewport, not muted.
        yield* manager.setChrome(opened.tabId, { viewportSetting: { _tag: 'Fill' }, muted: false });
        const afterUnchanged = (yield* manager.list()).revision;
        const changed = yield* manager.setChrome(opened.tabId, { muted: true, zoomPercent: 150 });
        const events = yield* Stream.runCollect(Stream.fromSubscription(subscription).pipe(Stream.take(1)));
        const committed = yield* manager.getCommitted(opened.tabId);
        return { before, afterUnchanged, changed, events: [...events] as BrowserTabEvent[], committed };
      }),
    );
    expect(result.afterUnchanged).toBe(result.before);
    expect(result.events).toEqual([expect.objectContaining({ type: 'chrome', revision: result.before + 1 })]);
    expect(result.changed).toMatchObject({ muted: true, zoomPercent: 150 });
    expect(result.committed).toMatchObject({ muted: true, zoomPercent: 150 });
  });
});
