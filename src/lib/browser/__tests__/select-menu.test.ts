import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import type { ViewerOutput } from '../host-types.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-7): `<select>` menus with a scripted CDP session — only the controller is offered
// a menu, a mismatched id is ignored, and a handoff or navigation withdraws the offer.

afterEach(async () => {
  await stopServerBrowser();
});

const MENU = {
  options: [
    { label: 'One', disabled: false },
    { label: 'Two', disabled: false },
    { label: 'Three', disabled: false },
  ],
  selectedIndex: 0,
  x: 10,
  y: 20,
  width: 120,
  height: 24,
};

/** Scripts the page: a guarded dropdown select under every press, described by MENU. */
const scriptSelect = (cdp: FakeCdp) => {
  cdp.reply = (method, params) => {
    const call = params as { functionDeclaration?: string; contextId?: number } | undefined;
    if (method === 'Runtime.evaluate' && call?.contextId === undefined) return { result: { objectId: 'select-1' } };
    if (method === 'Runtime.callFunctionOn' && call?.functionDeclaration?.includes('labelLimit')) return { result: { value: MENU } };
    return undefined;
  };
};

async function openTab(harness: HostHarness): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  return { snapshot, page };
}

async function attach(harness: HostHarness, tabId: string, page: FakePage) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  const cdp = harness.context.viewerCdps.get(page)!.at(-1)!;
  scriptSelect(cdp);
  const seen: ViewerOutput[] = [];
  return {
    cdp,
    send: (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message)),
    outputs: async () => {
      await settle();
      seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return seen;
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

type Attached = Awaited<ReturnType<typeof attach>>;

const press = async (viewer: Attached) => {
  await viewer.send({ type: 'mouse', action: 'down', x: 15, y: 25, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
  await viewer.send({ type: 'mouse', action: 'up', x: 15, y: 25, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
};
const menus = async (viewer: Attached) =>
  (await viewer.outputs()).filter((output): output is Extract<ViewerOutput, { type: 'selectMenu' }> => output.type === 'selectMenu');
const closedMenus = async (viewer: Attached) => (await viewer.outputs()).filter((output) => output.type === 'selectMenuClosed');
const chooseCalls = (cdp: FakeCdp) =>
  cdp.sent.filter(
    (entry) => entry.method === 'Runtime.callFunctionOn' && (entry.params as { functionDeclaration: string }).functionDeclaration.includes('option.selected = true'),
  );

describe('select menus', () => {
  it('offers the menu to the controller only, after the guarded press is released', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    const watcher = await attach(harness, snapshot.tabId, page);
    await press(controller);
    await press(watcher);
    const offered = await menus(controller);
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ type: 'selectMenu', ...MENU });
    expect(await menus(watcher)).toEqual([]);
    // The guard's listeners are removed after the dispatched press.
    expect(
      controller.cdp.sent.some(
        (entry) => entry.method === 'Runtime.callFunctionOn' && (entry.params as { functionDeclaration: string }).functionDeclaration.includes('this.stop()'),
      ),
    ).toBe(true);
  });

  it('ignores a choice with another id and applies the offered one with a user gesture', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    await press(viewer);
    const [menu] = await menus(viewer);
    await viewer.send({ type: 'selectMenu', id: 'not-the-offer', index: 2 });
    expect(chooseCalls(viewer.cdp)).toEqual([]);
    await viewer.send({ type: 'selectMenu', id: menu!.id, index: 2 });
    expect(chooseCalls(viewer.cdp).map((entry) => entry.params)).toEqual([
      expect.objectContaining({ objectId: 'select-1', arguments: [{ value: 2 }], userGesture: true }),
    ]);
    // A second answer to the same offer does nothing.
    await viewer.send({ type: 'selectMenu', id: menu!.id, index: 1 });
    expect(chooseCalls(viewer.cdp)).toHaveLength(1);
  });

  it('withdraws the menu from the old controller when another viewer takes control', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId, page);
    const second = await attach(harness, snapshot.tabId, page);
    await press(first);
    const [menu] = await menus(first);
    await second.send({ type: 'takeControl' });
    expect(await closedMenus(first)).toEqual([{ type: 'selectMenuClosed', id: menu!.id }]);
    expect(first.cdp.sent).toContainEqual({ method: 'Runtime.releaseObject', params: { objectId: 'select-1' } });
    await first.send({ type: 'selectMenu', id: menu!.id, index: 1 });
    expect(chooseCalls(first.cdp)).toEqual([]);
  });

  it('withdraws the menu on a main-frame navigation', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    await press(viewer);
    const [menu] = await menus(viewer);
    page.load('https://b.test/', 'B');
    expect(await closedMenus(viewer)).toEqual([{ type: 'selectMenuClosed', id: menu!.id }]);
  });

  it('offers nothing when no dropdown select is under the press', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    viewer.cdp.reply = null;
    await press(viewer);
    expect(await menus(viewer)).toEqual([]);
  });
});
