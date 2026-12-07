import { Effect, Exit, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAwakeClock } from '../lifecycle/awake-clock.js';
import type { SystemMemoryLevel } from '../lifecycle/browser-page-urgent-discard.js';
import { ServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { desktopPages, fakeDesktop } from '../desktop/__tests__/desktop-fakes.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('Memory Saver on the host (PAN-6037, ORCA-55)', () => {
  let level: SystemMemoryLevel;
  let sample: () => void;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    level = 'none';
    sample = () => {};
  });

  afterEach(async () => {
    await stopServerBrowser();
    vi.useRealTimers();
  });

  /** A host whose Memory Saver runs on an awake clock over the fake wall and monotonic clocks. */
  function harness(extra: Partial<ServerBrowserDeps> = {}): HostHarness {
    const clock = createAwakeClock({
      wallNow: () => Date.now(),
      // Like Linux CLOCK_MONOTONIC: a system-time jump (sleep) does not move it.
      monotonicNow: () => performance.now(),
      after: (beat, ms) => void setTimeout(beat, ms),
    });
    return hostHarness({
      deps: {
        recovery: { subscribeResume: () => () => {}, readClock: () => void clock.now() },
        memorySaver: {
          policy: () => ({ enabled: true, idleMs: 4 * HOUR }),
          now: () => clock.now(),
          awake: () => true,
          memoryLevel: () => level,
          subscribeMemorySamples: (listener) => {
            sample = listener;
            return () => {};
          },
        },
        ...extra,
      },
    });
  }

  const open = async (h: HostHarness, url?: string) => {
    const opened = await Effect.runPromise(
      (await h.host()).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, ...(url ? { url } : {}) }),
    );
    await settle();
    return opened;
  };
  const lifecycle = async (h: HostHarness, tabId: string) =>
    (await Effect.runPromise((await h.host()).listTabs({ includeHidden: true }))).tabs.find((tab) => tab.tabId === tabId)!
      .lifecycle;

  /** Advances fake time in steps, letting async probe and free work settle between steps. */
  const advance = async (ms: number, step = 20_000) => {
    for (let done = 0; done < ms; done += step) {
      await vi.advanceTimersByTimeAsync(Math.min(step, ms - done));
      await settle();
    }
  };

  it('frees an unviewed tab after 4 h of awake time', async () => {
    const h = harness();
    const tab = await open(h);
    await advance(4 * HOUR - MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Live' });
    await advance(MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });
    expect(h.context.pagesOpened[0]!.closed).toBe(true);
  });

  it('PAN-6050: never frees a native desktop tab', async () => {
    const pages = desktopPages();
    const h = harness({ desktopChannel: fakeDesktop().channel, connectDesktopPage: pages.connect as never });
    const tab = await open(h);
    expect(tab.render).toBe('desktop');
    await advance(5 * HOUR);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Live' });
    expect(pages.context.pagesOpened[0]!.closed).toBe(false);
  });

  it('does not count a 3 h sleep as idle time', async () => {
    const h = harness();
    const tab = await open(h);
    await advance(HOUR);
    // The machine sleeps: the wall clock jumps, timers skip, the monotonic clock stands still.
    vi.setSystemTime(Date.now() + 3 * HOUR);
    await advance(MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Live' });
    await advance(3 * HOUR - 2 * MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Live' });
    await advance(2 * MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });
  });

  it('refuses to free a tab with edited form fields', async () => {
    const h = harness();
    const tab = await open(h);
    h.context.cdps.get(h.context.pagesOpened[0]!)!.probe = { edited: true, audio: false, pdf: false };
    await advance(4 * HOUR + MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Live' });
    expect(h.context.pagesOpened[0]!.closed).toBe(false);
  });

  it('never frees a tab with a viewer or a protection', async () => {
    const h = harness();
    const viewed = await open(h);
    const protectedTab = await open(h);
    const host = await h.host();
    const viewerScope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(
      host
        .attachViewer({ tabId: viewed.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 })
        .pipe(Scope.provide(viewerScope)),
    );
    await Effect.runPromise(host.protect(protectedTab.tabId, 'agent'));
    await advance(5 * HOUR);
    expect(await lifecycle(h, viewed.tabId)).toEqual({ _tag: 'Live' });
    expect(await lifecycle(h, protectedTab.tabId)).toEqual({ _tag: 'Live' });
  });

  it('frees a tab once its last stream viewer detaches (PAN-6038)', async () => {
    const h = harness();
    const viewed = await open(h);
    const host = await h.host();
    const viewerScope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(
      host
        .attachViewer({ tabId: viewed.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 })
        .pipe(Scope.provide(viewerScope)),
    );
    await advance(5 * HOUR);
    expect(await lifecycle(h, viewed.tabId)).toEqual({ _tag: 'Live' });
    await Effect.runPromise(Scope.close(viewerScope, Exit.void));
    await advance(4 * HOUR + MIN);
    expect(await lifecycle(h, viewed.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });
  });

  it('under critical memory frees only the least recently viewed tab hidden 10 minutes, one per sample', async () => {
    const h = harness();
    const older = await open(h);
    await advance(MIN);
    const newer = await open(h);
    await advance(15 * MIN);
    level = 'critical';
    sample();
    await advance(1_000, 1_000);
    expect(await lifecycle(h, older.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });
    expect(await lifecycle(h, newer.tabId)).toEqual({ _tag: 'Live' });
  });

  it('loads a freed tab at its saved entry and walks back with location.replace', async () => {
    const h = harness();
    const tab = await open(h, 'https://a.test/');
    const page = h.context.pagesOpened[0]!;
    h.context.cdps.get(page)!.history = {
      currentIndex: 1,
      entries: [{ url: 'https://a.test/' }, { url: 'https://b.test/' }],
    };
    page.load('https://b.test/', 'B');
    await advance(4 * HOUR + MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });

    const host = await h.host();
    await Effect.runPromise(host.loadTab(tab.tabId));
    const reloaded = h.context.pagesOpened.at(-1)!;
    expect(reloaded).not.toBe(page);
    expect(reloaded.gotos).toEqual(['https://b.test/']);
    const snapshot = await Effect.runPromise(host.goHistory(tab.tabId, -1));
    expect(h.context.cdps.get(reloaded)!.sent).toContainEqual({
      method: 'Runtime.evaluate',
      params: { expression: 'location.replace("https://a.test/")' },
    });
    expect(snapshot.lifecycle).toEqual({ _tag: 'Live' });
  });

  it('still frees a tab that was viewed many times, 4 h after the last view', async () => {
    const h = harness();
    const tab = await open(h);
    const host = await h.host();
    // Twenty views a minute apart; the last one is at 19 min.
    for (let view = 0; view < 20; view++) {
      await Effect.runPromise(host.getTab(tab.tabId));
      await advance(MIN);
    }
    // 20 min now: 4 h after the last view is 4 h 19 min.
    await advance(4 * HOUR - 2 * MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Live' });
    await advance(2 * MIN);
    expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });
  });

  it('frees a tab again after it was freed and loaded, and keeps freeing after many frees', async () => {
    const h = harness();
    const host = await h.host();
    const tabs = [await open(h), await open(h), await open(h), await open(h), await open(h)];
    await advance(4 * HOUR + MIN);
    for (const tab of tabs) expect(await lifecycle(h, tab.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });
    await Effect.runPromise(host.loadTab(tabs[0]!.tabId));
    await settle();
    expect(await lifecycle(h, tabs[0]!.tabId)).toEqual({ _tag: 'Live' });
    await advance(4 * HOUR + MIN);
    expect(await lifecycle(h, tabs[0]!.tabId)).toEqual({ _tag: 'Unloaded', reason: 'freed' });
  });
});

