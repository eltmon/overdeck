import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import type { ViewerOutput } from '../host-types.js';
import { clampFillViewport } from '../viewer-input.js';
import type { BrowserViewer } from '../viewer.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-6): viewer input reaches the page in arrival order, only from the controller;
// waiting hover moves and same-direction wheel ticks merge; resize is Fill, clamped (D-8).

afterEach(async () => {
  await stopServerBrowser();
});

async function openTab(harness: HostHarness): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  return { snapshot, page };
}

interface Attached {
  readonly cdp: FakeCdp;
  readonly send: (message: BrowserStreamInput) => Promise<void>;
  readonly outputs: () => Promise<ViewerOutput[]>;
  readonly close: () => Promise<void>;
}

async function attach(harness: HostHarness, tabId: string, page: FakePage): Promise<Attached> {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer: BrowserViewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  return {
    cdp: harness.context.viewerCdps.get(page)!.at(-1)!,
    send: (message) => Effect.runPromise(viewer.input(message)),
    outputs: async () => {
      await settle();
      return Effect.runPromise(Queue.clear(viewer.output));
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const mouse = (action: 'move' | 'down' | 'up', x: number, y: number, button: 'none' | 'left' = 'none') =>
  ({ type: 'mouse', action, x, y, button, buttons: button === 'left' && action === 'down' ? 1 : 0, clickCount: action === 'move' ? 0 : 1, modifiers: 0 }) as const;
const wheel = (deltaY: number, x = 10, y = 10) => ({ type: 'wheel', x, y, deltaX: 0, deltaY, modifiers: 0 }) as const;

const sentParams = (cdp: FakeCdp, method: string) =>
  cdp.sent.filter((entry) => entry.method === method).map((entry) => entry.params as Record<string, unknown>);

/** Holds the next mousePressed until the returned release runs. */
const holdNextPress = (cdp: FakeCdp) => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  cdp.hold = (method, params) => {
    if (method !== 'Input.dispatchMouseEvent' || (params as { type?: string }).type !== 'mousePressed') return undefined;
    cdp.hold = null;
    started.resolve();
    return gate.promise;
  };
  return { started: started.promise, release: () => gate.resolve() };
};

describe('viewer input', () => {
  it('drops input from a viewer that does not control the tab but accepts its takeControl', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    const watcher = await attach(harness, snapshot.tabId, page);
    await watcher.send(mouse('down', 5, 5, 'left'));
    await watcher.send({ type: 'text', text: 'ignored' });
    expect(sentParams(watcher.cdp, 'Input.dispatchMouseEvent')).toEqual([]);
    expect(sentParams(watcher.cdp, 'Input.insertText')).toEqual([]);
    await watcher.send({ type: 'takeControl' });
    const control = (await watcher.outputs()).filter((output) => output.type === 'control').at(-1);
    expect(control).toMatchObject({ controller: 'you' });
    await watcher.send(mouse('down', 5, 5, 'left'));
    expect(sentParams(watcher.cdp, 'Input.dispatchMouseEvent')).toHaveLength(1);
    await controller.send(mouse('down', 6, 6, 'left'));
    expect(sentParams(controller.cdp, 'Input.dispatchMouseEvent')).toEqual([]);
  });

  it('maps mouse, wheel, key and text to their CDP input calls', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    await viewer.send({ type: 'mouse', action: 'down', x: 12.5, y: 30, button: 'right', buttons: 2, clickCount: 1, modifiers: 2 });
    await viewer.send(wheel(-120, 40, 50));
    await viewer.send({ type: 'key', action: 'down', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r', modifiers: 0 });
    await viewer.send({ type: 'key', action: 'down', key: 'a', code: 'KeyA', modifiers: 4 });
    await viewer.send({ type: 'key', action: 'up', key: 'a', code: 'KeyA', modifiers: 4 });
    await viewer.send({ type: 'text', text: 'héllo' });
    expect(sentParams(viewer.cdp, 'Input.dispatchMouseEvent')).toEqual([
      { type: 'mousePressed', x: 12.5, y: 30, button: 'right', buttons: 2, clickCount: 1, modifiers: 2 },
      { type: 'mouseWheel', x: 40, y: 50, deltaX: 0, deltaY: -120, modifiers: 0 },
    ]);
    expect(sentParams(viewer.cdp, 'Input.dispatchKeyEvent')).toEqual([
      { type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 0, text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 },
      { type: 'rawKeyDown', key: 'a', code: 'KeyA', modifiers: 4, commands: ['selectAll'], windowsVirtualKeyCode: 65 },
      { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4 },
    ]);
    expect(sentParams(viewer.cdp, 'Input.insertText')).toEqual([{ text: 'héllo' }]);
  });

  it('collapses hover moves waiting behind a slow click to the last one', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    const held = holdNextPress(viewer.cdp);
    const click = viewer.send(mouse('down', 1, 1, 'left'));
    await held.started;
    const moves = [1, 2, 3, 4, 5].map((step) => viewer.send(mouse('move', step * 10, step * 10)));
    held.release();
    await Promise.all([click, ...moves]);
    const events = sentParams(viewer.cdp, 'Input.dispatchMouseEvent');
    expect(events.map((event) => event.type)).toEqual(['mousePressed', 'mouseMoved']);
    expect(events[1]).toMatchObject({ x: 50, y: 50 });
  });

  it('sums same-direction wheel ticks waiting behind a slow click and keeps a reversal separate', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    const held = holdNextPress(viewer.cdp);
    const click = viewer.send(mouse('down', 1, 1, 'left'));
    await held.started;
    const wheels = [wheel(10), wheel(20), wheel(30), wheel(-5)].map((tick) => viewer.send(tick));
    held.release();
    await Promise.all([click, ...wheels]);
    const scrolls = sentParams(viewer.cdp, 'Input.dispatchMouseEvent').filter((event) => event.type === 'mouseWheel');
    expect(scrolls.map((event) => event.deltaY)).toEqual([60, -5]);
  });

  it('clamps a controller resize to 240x240, records it in the snapshot and tells every viewer', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    const watcher = await attach(harness, snapshot.tabId, page);
    await controller.outputs();
    await watcher.outputs();
    await controller.send({ type: 'resize', width: 100, height: 100 });
    expect(page.viewport).toEqual({ width: 240, height: 240 });
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).viewport).toEqual({ width: 240, height: 240 });
    for (const viewer of [controller, watcher]) {
      expect((await viewer.outputs()).filter((output) => output.type === 'viewport')).toEqual([
        { type: 'viewport', width: 240, height: 240 },
      ]);
    }
  });

  it('ignores a watching viewer resize', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const { snapshot, page } = await openTab(harness);
    await attach(harness, snapshot.tabId, page);
    const watcher = await attach(harness, snapshot.tabId, page);
    const before = page.viewport;
    await watcher.send({ type: 'resize', width: 500, height: 400 });
    expect(page.viewport).toEqual(before);
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).viewport).toEqual(snapshot.viewport);
  });

  it('navigates to the normalized URL and stops loading through CDP', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    await viewer.send({ type: 'navigate', url: 'b.test/path' });
    await settle();
    expect(page.gotos.at(-1)).toBe('https://b.test/path');
    await viewer.send({ type: 'stopLoading' });
    expect(viewer.cdp.methods()).toContain('Page.stopLoading');
  });

  it('lifts held keys and buttons when the controller releases control', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId, page);
    await viewer.send({ type: 'key', action: 'down', key: 'Shift', code: 'ShiftLeft', modifiers: 8 });
    await viewer.send(mouse('down', 3, 4, 'left'));
    await viewer.send({ type: 'releaseControl' });
    expect(sentParams(viewer.cdp, 'Input.dispatchKeyEvent').at(-1)).toEqual({ type: 'keyUp', key: 'Shift', code: 'ShiftLeft' });
    expect(sentParams(viewer.cdp, 'Input.dispatchMouseEvent').at(-1)).toEqual({
      type: 'mouseReleased',
      button: 'left',
      x: 3,
      y: 4,
      buttons: 0,
      clickCount: 1,
    });
  });
});

describe('clampFillViewport', () => {
  it('keeps each side within 240..3840 and the area within 3840x2160', () => {
    expect(clampFillViewport(100, 100)).toEqual({ width: 240, height: 240 });
    expect(clampFillViewport(1280.4, 800.6)).toEqual({ width: 1280, height: 801 });
    expect(clampFillViewport(9000, 9000)).toEqual({ width: 3840, height: 2160 });
  });
});
