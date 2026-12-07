import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ServerTab, ViewerOutput } from '../host-types.js';
import { BrowserTabNotLiveError } from '../server-browser.js';
import { snapshotAfterEvent, type BrowserViewer } from '../viewer.js';
import { FakePage, hostHarness, settle, stopServerBrowser, type FakeCdp, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-4): one stream viewer of a tab — screencast, Chromium ack pacing, motion quality,
// stills, the bounded output queue and the tab events it turns into outputs.

afterEach(async () => {
  await stopServerBrowser();
  vi.useRealTimers();
});

async function openTab(harness: HostHarness, url = 'https://a.test/'): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load(url, 'A');
  await settle();
  return { snapshot, page };
}

interface Attached {
  readonly viewer: BrowserViewer;
  readonly cdp: FakeCdp;
  readonly drain: () => Promise<ViewerOutput[]>;
  readonly close: () => Promise<void>;
}

async function attach(
  harness: HostHarness,
  tabId: string,
  page: FakePage,
  options: { readonly maxWidth?: number; readonly maxHeight?: number; readonly quality?: number; readonly person?: boolean } = {},
): Promise<Attached> {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host
      .attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, ...options })
      .pipe(Scope.provide(scope)),
  );
  const cdp = harness.context.viewerCdps.get(page)!.at(-1)!;
  return {
    viewer,
    cdp,
    drain: () => Effect.runPromise(Queue.clear(viewer.output)),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const screencastStarts = (cdp: FakeCdp) =>
  cdp.sent.filter((entry) => entry.method === 'Page.startScreencast').map((entry) => entry.params);
const acks = (cdp: FakeCdp) => cdp.methods().filter((method) => method === 'Page.screencastFrameAck').length;
const ofType = <T extends ViewerOutput['type']>(outputs: ViewerOutput[], type: T) =>
  outputs.filter((output): output is Extract<ViewerOutput, { type: T }> => output.type === type);

describe('stream viewer (real timers)', () => {
  it('starts a JPEG screencast with the given size and quality on its own CDP session', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { cdp } = await attach(harness, snapshot.tabId, page, { maxWidth: 1920, maxHeight: 1080, quality: 55 });
    expect(cdp).not.toBe(harness.context.cdps.get(page));
    expect(screencastStarts(cdp)).toEqual([{ format: 'jpeg', quality: 55, maxWidth: 1920, maxHeight: 1080 }]);
  });

  it('sends the tab, its viewport and a still frame on attach when no frame arrives first', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { drain } = await attach(harness, snapshot.tabId, page);
    await settle();
    const outputs = await drain();
    expect(outputs[0]).toMatchObject({ type: 'tab', snapshot: { tabId: snapshot.tabId } });
    expect(outputs[1]).toEqual({ type: 'viewport', width: 1280, height: 800 });
    const frames = ofType(outputs, 'frame');
    expect(frames).toHaveLength(1);
    expect(Buffer.from(frames[0]!.data).toString()).toBe('still');
  });

  it('marks a viewer as a person only when the route says so (PAN-6046 D-8)', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    await attach(harness, snapshot.tabId, page);
    await attach(harness, snapshot.tabId, page, { person: true });
    const host = await harness.host();
    const tab = await Effect.runPromise(host.withLiveTab(snapshot.tabId, async (live: ServerTab) => live));
    expect([...tab.viewerSet].map((viewer) => viewer.person)).toEqual([false, true]);
  });

  it('queues screencast frames as raw JPEG bytes', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { cdp, drain } = await attach(harness, snapshot.tabId, page);
    await settle();
    await drain();
    cdp.frame('jpeg-1', 1);
    const [frame] = ofType(await drain(), 'frame');
    expect(Buffer.from(frame!.data).toString()).toBe('jpeg-1');
  });

  it('pushes a new tab snapshot when the page navigates', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { drain } = await attach(harness, snapshot.tabId, page);
    await settle();
    await drain();
    page.load('https://b.test/', 'B');
    await settle();
    const tabs = ofType(await drain(), 'tab');
    expect(tabs.at(-1)?.snapshot.navStatus).toMatchObject({ url: 'https://b.test/' });
  });

  it('pushes gone once when the tab is closed', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { drain } = await attach(harness, snapshot.tabId, page);
    await settle();
    await drain();
    await Effect.runPromise((await harness.host()).closeTab(snapshot.tabId));
    await settle();
    const outputs = await drain();
    expect(outputs.filter((output) => output.type === 'gone' || output.type === 'reconnect')).toEqual([{ type: 'gone' }]);
    expect(outputs.at(-1)).toEqual({ type: 'gone' });
  });

  it('pushes reconnect when a crash replaces the page', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { drain } = await attach(harness, snapshot.tabId, page);
    await settle();
    await drain();
    page.crash();
    await settle();
    expect(harness.context.pagesOpened.at(-1)).not.toBe(page);
    const outputs = await drain();
    expect(outputs.filter((output) => output.type === 'gone' || output.type === 'reconnect')).toEqual([
      { type: 'reconnect' },
    ]);
  });

  it('pushes popup with the adopted tab id', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { drain } = await attach(harness, snapshot.tabId, page);
    await settle();
    await drain();
    const popup = new FakePage(harness.context);
    popup.currentUrl = 'https://popup.test/';
    harness.context.pagesOpened.push(popup);
    page.emit('popup', popup);
    await settle();
    const tabs = (await Effect.runPromise((await harness.host()).listTabs({ includeHidden: true }))).tabs;
    const adopted = tabs.find((tab) => tab.openerTabId === snapshot.tabId)!;
    expect(ofType(await drain(), 'popup')).toEqual([{ type: 'popup', tabId: adopted.tabId }]);
  });

  it('stops the screencast and detaches its session when the scope closes', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { cdp, close } = await attach(harness, snapshot.tabId, page);
    await settle();
    await close();
    expect(cdp.methods().at(-1)).toBe('Page.stopScreencast');
    expect(cdp.detached).toBe(true);
    expect(harness.context.cdps.get(page)!.detached).toBe(false);
  });
});

describe('stream viewer (fake timers)', () => {
  const useFakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });

  it('spaces Chromium screencast acks at least 33 ms apart', async () => {
    useFakeClock();
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { cdp, drain } = await attach(harness, snapshot.tabId, page);
    await vi.advanceTimersByTimeAsync(0);
    await drain();
    for (const id of [1, 2, 3]) cdp.frame(`frame-${id}`, id);
    for (const frame of ofType(await drain(), 'frame')) Effect.runFork(frame.ack);
    await vi.advanceTimersByTimeAsync(0);
    expect(acks(cdp)).toBe(1);
    await vi.advanceTimersByTimeAsync(32);
    expect(acks(cdp)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(acks(cdp)).toBe(2);
    await vi.advanceTimersByTimeAsync(32);
    expect(acks(cdp)).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(acks(cdp)).toBe(3);
    expect(cdp.sent.filter((entry) => entry.method === 'Page.screencastFrameAck').map((entry) => entry.params)).toEqual([
      { sessionId: 1 },
      { sessionId: 2 },
      { sessionId: 3 },
    ]);
  });

  it('drops to half scale at quality 50 for four frames within 300 ms of a wheel, and back after 200 ms', async () => {
    useFakeClock();
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { viewer, cdp, drain } = await attach(harness, snapshot.tabId, page);
    await vi.advanceTimersByTimeAsync(0);
    await drain();
    await Effect.runPromise(viewer.input({ type: 'wheel', x: 10, y: 10, deltaX: 0, deltaY: 120, modifiers: 0 }));
    for (const id of [1, 2, 3, 4]) {
      cdp.frame(`frame-${id}`, id);
      await vi.advanceTimersByTimeAsync(id < 4 ? 50 : 0);
    }
    expect(screencastStarts(cdp)).toEqual([
      { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800 },
      { format: 'jpeg', quality: 50, maxWidth: 640, maxHeight: 400 },
    ]);
    await vi.advanceTimersByTimeAsync(199);
    expect(screencastStarts(cdp)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(screencastStarts(cdp).at(-1)).toEqual({ format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800 });
    await vi.advanceTimersByTimeAsync(0);
    // The settled screencast may not repaint, so a still follows.
    expect(ofType(await drain(), 'frame').map((frame) => Buffer.from(frame.data).toString()).at(-1)).toBe('still');
  });

  it('keeps full quality for frames that are not after a wheel', async () => {
    useFakeClock();
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { cdp } = await attach(harness, snapshot.tabId, page);
    await vi.advanceTimersByTimeAsync(1_000);
    for (const id of [1, 2, 3, 4, 5]) {
      cdp.frame(`frame-${id}`, id);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(screencastStarts(cdp)).toHaveLength(1);
  });

  it('compacts a full queue to the latest control, viewport and tab and acks every dropped frame', async () => {
    useFakeClock();
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const { cdp, drain } = await attach(harness, snapshot.tabId, page);
    await vi.advanceTimersByTimeAsync(0);
    // The queue holds tab, viewport, control and the still; 60 frames fill it and 10 are dropped.
    for (let id = 1; id <= 70; id++) cdp.frame(`frame-${id}`, id);
    page.load('https://b.test/', 'B');
    await vi.advanceTimersByTimeAsync(0);
    const outputs = await drain();
    expect(ofType(outputs, 'frame')).toEqual([]);
    expect(outputs[0]).toMatchObject({ type: 'control', controller: 'you' });
    expect(outputs[1]).toEqual({ type: 'viewport', width: 1280, height: 800 });
    // PAN-6039: the owner's tabs are latest-only state too; PAN-6052 adds the recording and document page.
    expect(outputs.slice(2).every((output) => ['tab', 'tabs', 'recordingState', 'documentPage'].includes(output.type))).toBe(true);
    expect(ofType(outputs, 'documentPage')).toHaveLength(1);
    expect(ofType(outputs, 'tabs')).toHaveLength(1);
    const tabs = ofType(outputs, 'tab');
    expect(tabs.at(-1)?.snapshot.navStatus).toMatchObject({ url: 'https://b.test/' });
    await vi.advanceTimersByTimeAsync(70 * 33);
    expect(acks(cdp)).toBe(70);
  });
});

describe('snapshotAfterEvent', () => {
  const previous: BrowserTabSnapshot = {
    tabId: 'tab-1',
    owner: { kind: 'floating' },
    profileId: 'default',
    navStatus: { _tag: 'Success', url: 'https://a.test/', title: 'A' },
    lifecycle: { _tag: 'Live' },
    canGoBack: false,
    canGoForward: false,
    viewport: { width: 1280, height: 800 },
    hidden: false,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  };
  const base = { tabId: 'tab-1', createdAt: '2026-12-05T00:00:09.000Z', serverEpoch: 'e', revision: 2 };

  // The manager publishes before it commits, so the viewer builds the snapshot from the event.
  it('takes a navigated snapshot as is', () => {
    const next = { ...previous, navStatus: { _tag: 'Loading', url: 'https://b.test/', title: '' } } as const;
    expect(snapshotAfterEvent(previous, { ...base, type: 'navigated', snapshot: next })).toBe(next);
  });

  it('applies a failed load and a lifecycle change to the previous snapshot', () => {
    expect(
      snapshotAfterEvent(previous, { ...base, type: 'failed', url: 'https://b.test/', title: '', code: -102, description: 'refused' }),
    ).toEqual({
      ...previous,
      navStatus: { _tag: 'LoadFailed', url: 'https://b.test/', title: '', code: -102, description: 'refused' },
      updatedAt: base.createdAt,
    });
    expect(snapshotAfterEvent(previous, { ...base, type: 'lifecycle', lifecycle: { _tag: 'Crashed', url: 'https://a.test/', crashCount: 3 } })).toEqual({
      ...previous,
      lifecycle: { _tag: 'Crashed', url: 'https://a.test/', crashCount: 3 },
      updatedAt: base.createdAt,
    });
  });

  it('ignores events that do not change the snapshot', () => {
    expect(snapshotAfterEvent(previous, { ...base, type: 'popupBlocked', reason: 'denied_scheme' })).toBeNull();
  });
});

describe('attaching to a tab that stopped (PAN-6038, FR-12)', () => {
  it('does not relaunch a crashed tab on attach and reports why', async () => {
    let now = 1_000_000;
    const harness = hostHarness({ deps: { now: () => now } });
    const { snapshot, page } = await openTab(harness);
    let current = page;
    for (let crash = 1; crash <= 3; crash++) {
      current.crash();
      await settle();
      now += 60_000;
      current = harness.context.pagesOpened.at(-1)!;
    }
    const host = await harness.host();
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).lifecycle).toMatchObject({ _tag: 'Crashed', crashCount: 3 });
    const pagesBefore = harness.context.pagesOpened.length;
    const scope = await Effect.runPromise(Scope.make());
    const refused = await Effect.runPromise(
      Effect.flip(
        host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
      ),
    );
    expect(refused).toBeInstanceOf(BrowserTabNotLiveError);
    expect((refused as BrowserTabNotLiveError).snapshot.lifecycle).toMatchObject({ _tag: 'Crashed' });
    expect(harness.context.pagesOpened).toHaveLength(pagesBefore);
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).lifecycle).toMatchObject({ _tag: 'Crashed' });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
