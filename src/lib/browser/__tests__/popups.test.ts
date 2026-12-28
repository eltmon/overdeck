import type { BrowserTabEvent } from '@overdeck/contracts';
import { Effect, Fiber, Stream } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { ownerKey } from '../owner-work.js';
import { isDeniedPopupUrl } from '../popups.js';
import { ServerBrowser } from '../server-browser.js';
import { FakePage, hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

afterEach(async () => {
  await stopServerBrowser();
});

async function openerTab(harness: HostHarness) {
  const opened = await harness.run(
    Effect.gen(function* () {
      return yield* (yield* ServerBrowser).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } });
    }),
  );
  return { opened, page: harness.context.pagesOpened[0]! };
}

function emitPopup(harness: HostHarness, opener: FakePage, url: string): FakePage {
  const popup = new FakePage(harness.context);
  popup.currentUrl = url;
  harness.context.pagesOpened.push(popup);
  opener.emit('popup', popup);
  return popup;
}

const listAll = (harness: HostHarness) =>
  harness.run(
    Effect.gen(function* () {
      return (yield* (yield* ServerBrowser).listTabs({ includeHidden: true })).tabs;
    }),
  );

/** Collects tab events published while `work` runs. */
async function eventsDuring(harness: HostHarness, work: () => Promise<void>): Promise<BrowserTabEvent[]> {
  const service = await harness.host();
  const collected: BrowserTabEvent[] = [];
  const fiber = Effect.runFork(Stream.runForEach(service.events, (event) => Effect.sync(() => void collected.push(event))));
  await settle();
  await work();
  await settle();
  await Effect.runPromise(Fiber.interrupt(fiber));
  return collected;
}

describe('popup adoption (PAN-6037, T3-10)', () => {
  it('adopts a popup as a tab of the opener owner with openerTabId', async () => {
    const harness = hostHarness();
    const { opened, page } = await openerTab(harness);
    emitPopup(harness, page, 'https://example.com/');
    await settle();
    const tabs = await listAll(harness);
    expect(tabs).toHaveLength(2);
    expect(tabs[1]).toMatchObject({
      owner: { kind: 'issue', issueId: 'PAN-1' },
      openerTabId: opened.tabId,
      profileId: 'default',
      // The fake popup has already loaded when it is adopted, so its load is reported at once.
      navStatus: { _tag: 'Success', url: 'https://example.com/' },
    });
  });

  it("adopts a linked tab's popup with its opener's execution host (PAN-6047)", async () => {
    const fly = { kind: 'linked', environmentId: 'env-fly', label: 'fly-box' } as const;
    const harness = hostHarness({ deps: { validateExecutionHost: () => fly } });
    const opened = await harness.run(
      Effect.gen(function* () {
        return yield* (yield* ServerBrowser).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, executionHost: fly });
      }),
    );
    const linkedContext = harness.contexts.get('default@env-fly')!;
    const popup = new FakePage(linkedContext);
    popup.currentUrl = 'https://example.com/';
    linkedContext.pagesOpened.push(popup);
    linkedContext.pagesOpened[0]!.emit('popup', popup);
    await settle();
    const tabs = await listAll(harness);
    expect(tabs.find((tab) => tab.openerTabId === opened.tabId)?.executionHost).toEqual(fly);
  });

  it("adopts a floating tab's popup into the same group (PAN-6039 D-18)", async () => {
    const harness = hostHarness();
    await harness.run(
      Effect.gen(function* () {
        return yield* (yield* ServerBrowser).openTab({ owner: { kind: 'floating', group: 'g1' } });
      }),
    );
    emitPopup(harness, harness.context.pagesOpened[0]!, 'https://example.com/');
    await settle();
    const tabs = await listAll(harness);
    expect(tabs.map((tab) => tab.owner)).toEqual([
      { kind: 'floating', group: 'g1' },
      { kind: 'floating', group: 'g1' },
    ]);
  });

  it('closes a popup that opens a denied scheme and creates no tab', async () => {
    const harness = hostHarness();
    const { page } = await openerTab(harness);
    const popup = emitPopup(harness, page, 'data:text/html,x');
    await settle();
    expect(popup.closed).toBe(true);
    expect(await listAll(harness)).toHaveLength(1);
  });

  it('closes an adopted popup whose first committed URL is denied', async () => {
    const harness = hostHarness();
    const { page } = await openerTab(harness);
    const popup = emitPopup(harness, page, 'about:blank');
    await settle();
    expect(await listAll(harness)).toHaveLength(2);
    popup.currentUrl = 'file:///etc/passwd';
    popup.emit('framenavigated', popup.mainFrameRef);
    await settle();
    expect(popup.closed).toBe(true);
    expect(await listAll(harness)).toHaveLength(1);
  });

  it('closes a popup past the tab cap and tells the opener', async () => {
    const harness = hostHarness({ config: { maxTabs: 1 } });
    const { opened, page } = await openerTab(harness);
    let popup: FakePage | undefined;
    const events = await eventsDuring(harness, async () => {
      popup = emitPopup(harness, page, 'https://example.com/');
    });
    expect(popup!.closed).toBe(true);
    expect(await listAll(harness)).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'popupBlocked', tabId: opened.tabId, reason: 'tab_limit_reached' }),
    );
  });

  it('adopts a popup at the tab cap when a tab of finished work makes room (PAN-7711)', async () => {
    let now = 0;
    const closed: string[] = [];
    const harness = hostHarness({
      config: { maxTabs: 2 },
      deps: {
        now: () => now,
        store: {
          listRows: async () => [{
            tab_id: 'done', owner_kind: 'issue', owner_ref: 'PAN-9', profile_id: 'default', url: 'https://done.test/', title: 'done', history_json: null, scroll_json: null,
            viewport_json: '{"width":1280,"height":800}', hidden: 0, opener_tab_id: null, position: 0, created_at: 1, updated_at: 1,
          }],
          insert: async () => {}, update: async () => {}, remove: async () => {},
        },
        ownerWork: async () => new Map([[ownerKey({ kind: 'issue', issueId: 'PAN-9' }), { work: 'finished', finishedAt: 0, title: null }]]),
        closedTabs: { record: async (tab) => String(closed.push(tab.tabId)), list: async () => [], remove: async () => true, clear: async () => 0 },
      },
    });
    const { opened, page } = await openerTab(harness);
    now = 120_000;
    const popup = emitPopup(harness, page, 'https://example.com/');
    await settle();
    expect(popup.closed).toBe(false);
    expect(closed).toEqual(['done']);
    expect((await listAll(harness)).map((tab) => tab.openerTabId ?? tab.tabId)).toEqual([opened.tabId, opened.tabId]);
  });
});

describe('isDeniedPopupUrl', () => {
  it.each([
    ['about:blank', false],
    ['', false],
    ['https://example.com', false],
    ['about:srcdoc', true],
    ['chrome://settings', true],
    ['data:text/html,x', true],
    ['devtools://devtools', true],
    ['file:///etc/passwd', true],
    ['filesystem:https://x/y', true],
    ['javascript:alert(1)', true],
    ['view-source:https://example.com', true],
  ])('%s → %s', (url, denied) => {
    expect(isDeniedPopupUrl(url)).toBe(denied);
  });
});
