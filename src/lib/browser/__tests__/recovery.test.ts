import type { BrowserTabEvent, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Fiber, Stream } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';

import { CRASH_LOOP_WINDOW_MS } from '../recovery.js';
import { ServerBrowser } from '../server-browser.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

afterEach(async () => {
  await stopServerBrowser();
});

const service = (harness: HostHarness) => harness.host();

async function openLive(harness: HostHarness, url: string): Promise<BrowserTabSnapshot> {
  const opened = await (await service(harness)).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url }).pipe(Effect.runPromise);
  const page = harness.context.pagesOpened.at(-1)!;
  page.load(url.endsWith('/') ? url : `${url}/`, 'A');
  await settle();
  return opened;
}

const getTab = async (harness: HostHarness, tabId: string) =>
  Effect.runPromise((await service(harness)).getTab(tabId));

async function eventsDuring(harness: HostHarness, work: () => Promise<void>): Promise<BrowserTabEvent[]> {
  const host = await service(harness);
  const collected: BrowserTabEvent[] = [];
  const fiber = Effect.runFork(Stream.runForEach(host.events, (event) => Effect.sync(() => void collected.push(event))));
  await settle();
  await work();
  await settle();
  await Effect.runPromise(Fiber.interrupt(fiber));
  return collected;
}

describe('crash recovery (PAN-6037, T3-16)', () => {
  it('replaces a crashed page in the same tab and reloads the crashed URL', async () => {
    const harness = hostHarness();
    const opened = await openLive(harness, 'https://a.test/');
    const first = harness.context.pagesOpened.at(-1)!;
    first.crash();
    await settle();
    const replacement = harness.context.pagesOpened.at(-1)!;
    expect(replacement).not.toBe(first);
    expect(first.closed).toBe(true);
    expect(replacement.gotos).toEqual(['https://a.test/']);
    const tab = await getTab(harness, opened.tabId);
    expect(tab.lifecycle).toEqual({ _tag: 'Live' });
    expect(tab.tabId).toBe(opened.tabId);
  });

  it('stops after the third crash within 5 minutes and marks the tab Crashed', async () => {
    let now = 1_000_000;
    const harness = hostHarness({ deps: { now: () => now } });
    const opened = await openLive(harness, 'https://a.test/');
    for (let crash = 1; crash <= 3; crash++) {
      harness.context.pagesOpened.at(-1)!.crash();
      await settle();
      now += 60_000;
    }
    expect(harness.context.pagesOpened).toHaveLength(3);
    expect((await getTab(harness, opened.tabId)).lifecycle).toEqual({ _tag: 'Crashed', url: 'https://a.test/', crashCount: 3 });
  });

  it('keeps reloading when crashes are more than 5 minutes apart', async () => {
    let now = 1_000_000;
    const harness = hostHarness({ deps: { now: () => now } });
    const opened = await openLive(harness, 'https://a.test/');
    for (let crash = 1; crash <= 3; crash++) {
      harness.context.pagesOpened.at(-1)!.crash();
      await settle();
      now += CRASH_LOOP_WINDOW_MS;
    }
    expect(harness.context.pagesOpened).toHaveLength(4);
    expect((await getTab(harness, opened.tabId)).lifecycle).toEqual({ _tag: 'Live' });
  });
});

describe('engine loss (PAN-6037, ORCA-57)', () => {
  it('leaves every tab Unloaded{restored} with a lifecycle event when the context closes unasked', async () => {
    const harness = hostHarness();
    const a = await openLive(harness, 'https://a.test/');
    const b = await openLive(harness, 'https://b.test/');
    const events = await eventsDuring(harness, async () => {
      for (const page of harness.context.pagesOpened) {
        page.closed = true;
        page.emit('close');
      }
      harness.contextsOptions()!.onContextClose!(harness.context as unknown as BrowserContext);
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    for (const tabId of [a.tabId, b.tabId]) {
      expect((await getTab(harness, tabId)).lifecycle).toEqual({ _tag: 'Unloaded', reason: 'restored' });
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'lifecycle', tabId, lifecycle: { _tag: 'Unloaded', reason: 'restored' } }),
      );
    }
    expect(events.filter((event) => event.type === 'closed')).toEqual([]);
  });

  it('relaunches on the next load', async () => {
    const harness = hostHarness();
    const a = await openLive(harness, 'https://a.test/');
    harness.contextsOptions()!.onContextClose!(harness.context as unknown as BrowserContext);
    await Effect.runPromise((await service(harness)).loadTab(a.tabId));
    expect(harness.createContexts).toHaveBeenCalledTimes(2);
    expect((await getTab(harness, a.tabId)).lifecycle).toEqual({ _tag: 'Live' });
    expect(harness.context.pagesOpened.at(-1)!.gotos).toEqual(['https://a.test/']);
  });

  it('marks tabs Unavailable after three failed relaunches within 10 minutes', async () => {
    let launches = 0;
    const harness = hostHarness({
      engine: {
        access: async () => {
          launches += 1;
          if (launches > 1) throw new Error('ENOENT');
        },
      },
    });
    const a = await openLive(harness, 'https://a.test/');
    harness.contextsOptions()!.onContextClose!(harness.context as unknown as BrowserContext);
    for (let attempt = 0; attempt < 3; attempt++) {
      await Effect.runPromise(Effect.flip((await service(harness)).loadTab(a.tabId)));
    }
    await settle();
    const lifecycle = (await getTab(harness, a.tabId)).lifecycle;
    expect(lifecycle).toMatchObject({ _tag: 'Unavailable', reason: 'engine_not_installed' });
    expect(lifecycle).not.toHaveProperty('fixCommand');
  });
});

describe('wake recovery (PAN-6037, ORCA-57)', () => {
  it('validates each live tab on system resume and replaces a page that no longer answers', async () => {
    let resume = () => {};
    const harness = hostHarness({
      deps: {
        recovery: {
          subscribeResume: (listener) => {
            resume = listener;
            return () => {};
          },
          readClock: () => {},
        },
      },
    });
    const healthy = await openLive(harness, 'https://a.test/');
    const stale = await openLive(harness, 'https://b.test/');
    const healthyPage = harness.context.pagesOpened[0]!;
    const stalePage = harness.context.pagesOpened[1]!;
    stalePage.crashed = true;
    resume();
    await settle();
    expect(healthyPage.closed).toBe(false);
    expect(stalePage.closed).toBe(true);
    const replacement = harness.context.pagesOpened.at(-1)!;
    expect(replacement).not.toBe(stalePage);
    expect(replacement.gotos).toEqual(['https://b.test/']);
    expect((await getTab(harness, healthy.tabId)).lifecycle).toEqual({ _tag: 'Live' });
    expect((await getTab(harness, stale.tabId)).lifecycle).toEqual({ _tag: 'Live' });
  });
});
