import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { DESIGN_BINDING, DESIGN_WORLD } from '../design/design-session.js';
import { OVERLAY_SOURCE } from '../design/overlay.generated.js';
import { PAGE_WORLD_INSTALL } from '../design/page-world.generated.js';
import type { ViewerOutput } from '../host-types.js';
import type { BrowserViewer } from '../viewer.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6040 (WI-11): Design Mode sessions on the host over /ws/browser (fake CDP).

afterEach(async () => {
  await stopServerBrowser();
});

const THEME = { ring: '#2563eb', ringForeground: '#ffffff', labelFont: 'monospace' };
const START = { type: 'designStart', tool: 'select', theme: THEME } as const;

async function openTab(harness: HostHarness, url = 'https://a.test/'): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage; cdp: FakeCdp }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load(url, 'A');
  await settle();
  return { snapshot, page, cdp: harness.context.cdps.get(page)! };
}

interface Attached {
  readonly cdp: FakeCdp;
  readonly send: (message: BrowserStreamInput) => Promise<void>;
  readonly outputs: () => Promise<ViewerOutput[]>;
}

const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
});

async function attach(harness: HostHarness, tabId: string, page: FakePage): Promise<Attached> {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  scopes.push(scope);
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
  };
}

const designOutputs = (outputs: ViewerOutput[]) => outputs.filter((output) => output.type.startsWith('design'));
const sent = (cdp: FakeCdp, method: string) =>
  cdp.sent.filter((entry) => entry.method === method).map((entry) => entry.params as Record<string, unknown>);

const leftPress = { type: 'mouse', action: 'down', x: 5, y: 5, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 } as const;

const overlayState = {
  tool: 'select',
  documentId: 'doc_1',
  hover: { id: 'el_1', label: 'button#pay', rect: { x: 1, y: 2, width: 3, height: 4 } },
  selection: [],
  region: null,
  regions: [],
  held: null,
  anchors: [],
  styleChanges: [],
  styleSeed: null,
};

describe('Design Mode session (PAN-6040 WI-11)', () => {
  it('answers a watching viewer’s designStart with no-control', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    await attach(harness, snapshot.tabId, page);
    const watcher = await attach(harness, snapshot.tabId, page);
    await watcher.send(START);
    expect(designOutputs(await watcher.outputs())).toEqual([
      expect.objectContaining({
        type: 'designState',
        active: false,
        unsupported: { reason: 'no-control', message: 'Take control of this tab to use Design Mode.' },
      }),
    ]);
    expect(sent(cdp, 'Page.createIsolatedWorld').filter((params) => params.worldName === DESIGN_WORLD)).toEqual([]);
  });

  it('answers blank on about:blank', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    page.currentUrl = 'about:blank';
    await controller.send(START);
    expect(designOutputs(await controller.outputs())).toEqual([
      expect.objectContaining({ active: false, unsupported: { reason: 'blank', message: 'Open a page first.' } }),
    ]);
  });

  it('answers pdf and injection-failed with their messages', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    cdp.reply = (method, params) =>
      method === 'Runtime.evaluate' && (params as { expression?: string }).expression === 'document.contentType'
        ? { result: { value: 'application/pdf' } }
        : undefined;
    await controller.send(START);
    expect(designOutputs(await controller.outputs())[0]).toMatchObject({ unsupported: { reason: 'pdf' } });

    cdp.reply = (method, params) =>
      method === 'Runtime.evaluate' && (params as { expression?: string }).expression === OVERLAY_SOURCE
        ? { exceptionDetails: { text: 'Uncaught', exception: { description: 'EvalError: blocked' } } }
        : undefined;
    await controller.send(START);
    expect(designOutputs(await controller.outputs())[0]).toMatchObject({
      active: false,
      unsupported: { reason: 'injection-failed', message: "Design Mode couldn't start on this page: EvalError: blocked." },
    });
  });

  it('evaluates the overlay in the overdeck-design world and pushes an active designState', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    await controller.send(START);
    expect(designOutputs(await controller.outputs())).toEqual([
      expect.objectContaining({ type: 'designState', active: true, tool: 'select', unsupported: null, ended: null }),
    ]);
    // The host adds its own bindings (the permission shim); Design Mode adds exactly one.
    const designBindings = () => sent(cdp, 'Runtime.addBinding').filter((params) => params.name === DESIGN_BINDING);
    expect(designBindings()).toEqual([{ name: DESIGN_BINDING, executionContextName: DESIGN_WORLD }]);
    // CP-3: the page-world script is registered for every new document, so react-grab loads before React.
    const pageWorldInstalls = () =>
      sent(cdp, 'Page.addScriptToEvaluateOnNewDocument').filter((params) => params.source === PAGE_WORLD_INSTALL);
    expect(pageWorldInstalls()).toEqual([{ source: PAGE_WORLD_INSTALL }]);
    expect(sent(cdp, 'Page.createIsolatedWorld')).toContainEqual({ frameId: 'main-frame', worldName: DESIGN_WORLD });
    const evaluations = sent(cdp, 'Runtime.evaluate').filter((params) => params.contextId === 7);
    const expressions = evaluations.map((params) => params.expression);
    const startExpression = `globalThis.__overdeckDesignOverlay.start(${JSON.stringify({ tool: 'select', theme: THEME })})`;
    expect(expressions).toContain(OVERLAY_SOURCE);
    expect(expressions).toContain(startExpression);
    expect(expressions.indexOf(OVERLAY_SOURCE)).toBeLessThan(expressions.indexOf(startExpression));

    // A repeated start (a reconnected viewer) re-sends the state and adds no second binding.
    await controller.send({ ...START, tool: 'grab' });
    expect(designOutputs(await controller.outputs())).toEqual([expect.objectContaining({ active: true, tool: 'grab' })]);
    expect(designBindings()).toHaveLength(1);
    expect(pageWorldInstalls()).toHaveLength(1);
  });

  it('forwards valid overlay batches to the controller and drops malformed ones', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    await controller.send(START);
    await controller.outputs();

    const call = (payload: unknown, executionContextId = 7) =>
      cdp.emit('Runtime.bindingCalled', { name: DESIGN_BINDING, payload: JSON.stringify(payload), executionContextId });
    call({ state: { ...overlayState, tool: 'lasso' }, events: [] });
    call({ state: { ...overlayState, surprise: true, hover: { id: 'el_1' } }, events: [] });
    cdp.emit('Runtime.bindingCalled', { name: DESIGN_BINDING, payload: '{not json', executionContextId: 7 });
    call({ state: overlayState, events: [] }, 99);
    expect(designOutputs(await controller.outputs())).toEqual([]);

    call({ state: overlayState, events: [{ kind: 'picked', id: 'el_1', label: 'button#pay' }] });
    expect(designOutputs(await controller.outputs())).toEqual([
      { type: 'designState', active: true, unsupported: null, ended: null, ...overlayState },
      { type: 'designPicked', id: 'el_1', label: 'button#pay' },
    ]);
  });

  it('runs a designTool queued behind a mouse press after the press', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    await controller.send(START);
    await controller.outputs();

    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    controller.cdp.hold = (method, params) => {
      if (method !== 'Input.dispatchMouseEvent' || (params as { type?: string }).type !== 'mousePressed') return undefined;
      controller.cdp.hold = null;
      return gate.promise.then(() => void order.push('press'));
    };
    cdp.hold = (method, params) => {
      if (method === 'Runtime.evaluate' && String((params as { expression?: string }).expression).includes('.setTool(')) {
        order.push('setTool');
      }
      return undefined;
    };
    const press = controller.send(leftPress);
    const tool = controller.send({ type: 'designTool', tool: 'region' });
    await settle();
    expect(order).toEqual([]);
    gate.resolve();
    await Promise.all([press, tool]);
    await settle();
    expect(order).toEqual(['press', 'setTool']);
  });

  it('never runs the <select> guard for a left press while Design Mode is on', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    await controller.send(leftPress);
    await settle();
    const guarded = sent(controller.cdp, 'Runtime.evaluate').length;
    expect(guarded).toBeGreaterThan(0);

    await controller.send(START);
    await controller.send({ ...leftPress, action: 'up', buttons: 0 });
    await controller.send(leftPress);
    await settle();
    expect(sent(controller.cdp, 'Runtime.evaluate')).toHaveLength(guarded);
  });

  it('designStop ends Design Mode for every viewer and stops the overlay', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId, page);
    const watcher = await attach(harness, snapshot.tabId, page);
    await controller.send(START);
    await controller.outputs();
    await watcher.outputs();
    await controller.send({ type: 'designStop' });
    const ended = { active: false, ended: { reason: 'stopped', message: '' } };
    expect(designOutputs(await controller.outputs())).toEqual([expect.objectContaining(ended)]);
    expect(designOutputs(await watcher.outputs())).toEqual([expect.objectContaining(ended)]);
    expect(sent(cdp, 'Runtime.evaluate').at(-1)!.expression).toBe('globalThis.__overdeckDesignOverlay.stop()');
  });
});
