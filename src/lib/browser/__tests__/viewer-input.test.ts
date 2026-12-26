import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { recordViewerInputSpy } = vi.hoisted(() => ({ recordViewerInputSpy: vi.fn() }));

vi.mock('../captures/tab-recording.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../captures/tab-recording.js')>()),
  recordViewerInput: recordViewerInputSpy,
}));

import type { ServerTab, ViewerOutput, ViewerState } from '../host-types.js';
import { CONTROL_RESTORE_DELAY_MS } from '../tab-control.js';
import { clampFillViewport, dispatchViewerInput, type ViewerInputDeps } from '../viewer-input.js';
import type { BrowserViewer } from '../viewer.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-6): viewer input reaches the page in arrival order, only from the controller;
// waiting hover moves and same-direction wheel ticks merge; resize is Fill, clamped (D-8).

afterEach(async () => {
  vi.useRealTimers();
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

describe('control restore after a disconnect (PAN-6951)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Accumulates `attached`'s outputs across calls, so an earlier `control` is not lost to a later drain. */
  const controlTracker = (attached: Attached) => {
    const seen: ViewerOutput[] = [];
    return async () => {
      seen.push(...(await attached.outputs()));
      return seen.filter((output) => output.type === 'control').at(-1) as Extract<ViewerOutput, { type: 'control' }>;
    };
  };

  it('sends a click after control is restored exactly once and never replays one sent before (PAN-6951)', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const a = await attach(harness, snapshot.tabId, page);
    const b = await attach(harness, snapshot.tabId, page);
    const bControl = controlTracker(b);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await a.close();
    await b.send(mouse('down', 5, 5, 'left'));
    await b.send(mouse('up', 5, 5, 'left'));
    await vi.advanceTimersByTimeAsync(CONTROL_RESTORE_DELAY_MS);
    expect(sentParams(b.cdp, 'Input.dispatchMouseEvent')).toEqual([]);
    const beforeClick = await bControl();
    expect(beforeClick).toMatchObject({ controller: 'you' });
    await b.send(mouse('down', 5, 5, 'left'));
    await b.send(mouse('up', 5, 5, 'left'));
    expect(sentParams(b.cdp, 'Input.dispatchMouseEvent').map((event) => event.type)).toEqual(['mousePressed', 'mouseReleased']);
    expect((await bControl()).generation).toBe(beforeClick.generation);
  });

  it("lifts the disconnected controller's held button before the restored viewer's click (PAN-6951)", async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const a = await attach(harness, snapshot.tabId, page);
    const b = await attach(harness, snapshot.tabId, page);
    const bControl = controlTracker(b);
    await a.send({ type: 'key', action: 'down', key: 'Shift', code: 'ShiftLeft', modifiers: 8 });
    await a.send(mouse('down', 3, 4, 'left'));
    const gate = Promise.withResolvers<void>();
    a.cdp.hold = (method, params) =>
      method === 'Input.dispatchMouseEvent' && (params as { type?: string }).type === 'mouseReleased' ? gate.promise : undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = a.close();
    await vi.advanceTimersByTimeAsync(CONTROL_RESTORE_DELAY_MS);
    expect(await bControl()).toMatchObject({ controller: 'you' });
    const clicking = b.send(mouse('down', 6, 6, 'left'));
    await settle();
    expect(sentParams(b.cdp, 'Input.dispatchMouseEvent')).toEqual([]);
    gate.resolve();
    await Promise.all([closing, clicking]);
    expect(sentParams(b.cdp, 'Input.dispatchMouseEvent')).toHaveLength(1);
    const aKeyEvents = sentParams(a.cdp, 'Input.dispatchKeyEvent');
    const aMouseEvents = sentParams(a.cdp, 'Input.dispatchMouseEvent');
    expect(aKeyEvents.at(-1)).toMatchObject({ type: 'keyUp', key: 'Shift', code: 'ShiftLeft' });
    expect(aMouseEvents.at(-1)).toMatchObject({ type: 'mouseReleased', button: 'left', x: 3, y: 4 });
  });
});

describe('clampFillViewport', () => {
  it('keeps each side within 240..3840 and the area within 3840x2160', () => {
    expect(clampFillViewport(100, 100)).toEqual({ width: 240, height: 240 });
    expect(clampFillViewport(1280.4, 800.6)).toEqual({ width: 1280, height: 801 });
    expect(clampFillViewport(9000, 9000)).toEqual({ width: 3840, height: 2160 });
  });
});

// PAN-6219 (D-6): the activation stamp is written before the input reaches the page, because
// Chromium raises the click (and the hand-off script reports it) while it handles that input.
describe('viewer activation stamp', () => {
  const T = 1_800_000_000_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A viewer whose session records `activatedAt` at the moment each call arrives. */
  const stampedViewer = () => {
    const calls: Array<{ readonly type: unknown; readonly activatedAt: number }> = [];
    const viewer = {
      id: 'v1',
      canOperate: true,
      push: () => {},
      selectMenu: null,
      contextPoint: null,
      scrolledAt: 0,
      activatedAt: 7,
      pressedKeys: new Map(),
      pressedButtons: new Map(),
      selectPress: null,
      session: {
        send: async (_method: string, params: { type?: unknown }) => {
          calls.push({ type: params.type, activatedAt: viewer.activatedAt });
          return {};
        },
      },
    } as unknown as ViewerState;
    const dispatch = (message: BrowserStreamInput) =>
      dispatchViewerInput({} as ServerTab, viewer, message, {} as ViewerInputDeps);
    return { viewer, calls, dispatch };
  };
  const key = (action: 'down' | 'up', name: string, text?: string) =>
    ({ type: 'key', action, key: name, code: name === 'Enter' ? 'Enter' : 'KeyA', modifiers: 0, ...(text ? { text } : {}) }) as const;

  it('stamps a left release before mouseReleased is sent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
    const { viewer, calls, dispatch } = stampedViewer();
    await dispatch(mouse('up', 5, 5, 'left'));
    expect(calls).toEqual([{ type: 'mouseReleased', activatedAt: T }]);
    expect(viewer.activatedAt).toBe(T);
  });

  it('stamps an Enter key-down before the key event is sent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
    const { calls, dispatch } = stampedViewer();
    await dispatch(key('down', 'Enter', '\r'));
    await dispatch(key('down', 'Enter'));
    expect(calls).toEqual([
      { type: 'keyDown', activatedAt: T },
      { type: 'rawKeyDown', activatedAt: T },
    ]);
  });

  it('leaves the stamp alone for a right release, a left press and another key', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
    const { viewer, dispatch } = stampedViewer();
    await dispatch({ ...mouse('up', 5, 5), button: 'right' });
    await dispatch(mouse('down', 5, 5, 'left'));
    await dispatch(key('down', 'a', 'a'));
    await dispatch(key('up', 'Enter'));
    expect(viewer.activatedAt).toBe(7);
  });

  it('records a right-button press as the context point and leaves it for other presses (PAN-6049)', async () => {
    const { viewer, dispatch } = stampedViewer();
    await dispatch({ ...mouse('down', 10, 20), button: 'right' });
    expect(viewer.contextPoint).toEqual({ x: 10, y: 20 });
    await dispatch(mouse('down', 30, 40, 'left'));
    await dispatch({ ...mouse('up', 50, 60), button: 'right' });
    expect(viewer.contextPoint).toEqual({ x: 10, y: 20 });
  });
});

describe('recording input (PAN-6052, D-7)', () => {
  it('hands a mouse press and a key-down to the recording after they reach the page', async () => {
    const order: string[] = [];
    recordViewerInputSpy.mockReset();
    recordViewerInputSpy.mockImplementation((_tab: unknown, message: BrowserStreamInput) => order.push(`record ${message.type}`));
    const viewer = {
      id: 'v1',
      canOperate: true,
      push: () => {},
      selectMenu: null,
      scrolledAt: 0,
      activatedAt: 0,
      pressedKeys: new Map(),
      pressedButtons: new Map(),
      selectPress: null,
      session: {
        send: async (method: string, params: { type?: unknown }) => {
          if (method.startsWith('Input.')) order.push(`${method} ${String(params.type)}`);
          return {};
        },
      },
    } as unknown as ViewerState;
    const tab = { design: null, dialog: null } as unknown as ServerTab;
    await dispatchViewerInput(tab, viewer, mouse('down', 5, 5, 'left'), {} as ViewerInputDeps);
    await dispatchViewerInput(tab, viewer, { type: 'key', action: 'down', key: 'a', code: 'KeyA', modifiers: 0, text: 'a' }, {} as ViewerInputDeps);
    expect(order).toEqual(['Input.dispatchMouseEvent mousePressed', 'record mouse', 'Input.dispatchKeyEvent keyDown', 'record key']);
    expect(recordViewerInputSpy.mock.calls[0]?.[0]).toBe(tab);
    recordViewerInputSpy.mockReset();
  });
});
