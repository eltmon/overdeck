import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { externalAppScheme } from '../external-app.js';
import type { ViewerOutput } from '../host-types.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-11): external-app links become a prompt for the controller only; refused
// schemes never prompt; a handoff re-offers the prompt with a new id.

afterEach(async () => {
  await stopServerBrowser();
});

async function openTab(harness: HostHarness): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage; cdp: FakeCdp }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://shop.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://shop.test/', 'Shop');
  await settle();
  return { snapshot, page, cdp: harness.context.cdps.get(page)! };
}

async function attach(harness: HostHarness, tabId: string) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  const seen: ViewerOutput[] = [];
  const read = async () => {
    await settle();
    seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
    return seen;
  };
  return {
    send: (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message)),
    prompts: async () => (await read()).filter((output): output is Extract<ViewerOutput, { type: 'externalApp' }> => output.type === 'externalApp'),
    closed: async () => (await read()).filter((output) => output.type === 'externalAppClosed'),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const requestNavigation = (cdp: FakeCdp, url: string, frameId = 'main-frame') =>
  cdp.emit('Page.frameRequestedNavigation', { frameId, url, reason: 'anchorClick', disposition: 'currentTab' });

describe('external-app prompts', () => {
  it('offers a mailto link to the controller only, with its scheme and the page origin', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId);
    requestNavigation(cdp, 'mailto:ada@example.com');
    const prompts = await controller.prompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ type: 'externalApp', url: 'mailto:ada@example.com', scheme: 'mailto', origin: 'https://shop.test' });
    expect(await watcher.prompts()).toEqual([]);
  });

  it('never prompts for web, refused or sub-frame navigations', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    for (const url of ['https://other.test/', 'about:blank', 'data:text/html,hi', 'javascript:alert(1)', 'file:///etc/hosts', 'blob:https://shop.test/1', 'chrome://settings', 'view-source:https://shop.test/']) {
      requestNavigation(cdp, url);
    }
    requestNavigation(cdp, 'slack://open', 'child-frame');
    expect(await controller.prompts()).toEqual([]);
  });

  it('re-offers the prompt with a new id when another viewer takes control', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    const second = await attach(harness, snapshot.tabId);
    requestNavigation(cdp, 'slack://open');
    const [offered] = await first.prompts();
    await second.send({ type: 'takeControl' });
    const [reoffered] = await second.prompts();
    expect(reoffered).toMatchObject({ scheme: 'slack', url: 'slack://open' });
    expect(reoffered!.id).not.toBe(offered!.id);
    expect(await first.closed()).toEqual([{ type: 'externalAppClosed', id: offered!.id }]);
  });

  it('closes the prompt when the controller answers it and ignores another id', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    requestNavigation(cdp, 'zoommtg://zoom.us/join');
    const [offered] = await controller.prompts();
    await controller.send({ type: 'externalApp', id: 'another', open: true });
    expect(await controller.closed()).toEqual([]);
    await controller.send({ type: 'externalApp', id: offered!.id, open: false });
    expect(await controller.closed()).toEqual([{ type: 'externalAppClosed', id: offered!.id }]);
  });
});

describe('externalAppScheme', () => {
  it('names app schemes and refuses web and denied ones', () => {
    expect(externalAppScheme('mailto:x@y')).toBe('mailto:');
    expect(externalAppScheme('SLACK://open')).toBe('slack:');
    for (const url of ['https://a', 'http://a', 'about:blank', 'data:,', 'javascript:1', 'file:///a', 'blob:x', 'no scheme']) {
      expect(externalAppScheme(url)).toBeNull();
    }
  });
});
