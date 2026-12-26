import type { BrowserDesignStateOutput, BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DESIGN_BINDING, DESIGN_DISCONNECT_GRACE_MS } from '../design/design-session.js';
import { OVERLAY_SOURCE } from '../design/overlay.generated.js';
import type { ViewerOutput } from '../host-types.js';
import { CONTROL_RESTORE_DELAY_MS } from '../tab-control.js';
import type { BrowserViewer } from '../viewer.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6040 (WI-12, FR-14): when Design Mode survives, resumes and ends.

afterEach(async () => {
  vi.useRealTimers();
  await stopServerBrowser();
});

const THEME = { ring: '#2563eb', ringForeground: '#ffffff', labelFont: 'monospace' };
const START = { type: 'designStart', tool: 'select', theme: THEME } as const;

interface Attached {
  readonly send: (message: BrowserStreamInput) => Promise<void>;
  readonly outputs: () => Promise<ViewerOutput[]>;
  readonly close: () => Promise<void>;
}

async function openTab(harness: HostHarness): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage; cdp: FakeCdp }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  return { snapshot, page, cdp: harness.context.cdps.get(page)! };
}

async function attach(harness: HostHarness, tabId: string, canOperate = true): Promise<Attached> {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer: BrowserViewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  return {
    send: (message) => Effect.runPromise(viewer.input(message)),
    outputs: async () => {
      await settle();
      return Effect.runPromise(Queue.clear(viewer.output));
    },
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await settle();
    },
  };
}

const designStates = (outputs: ViewerOutput[]) =>
  outputs.filter((output): output is BrowserDesignStateOutput => output.type === 'designState');

const overlayState = {
  tool: 'select',
  documentId: 'doc_1',
  hover: null,
  selection: [{ id: 'el_1', label: 'button#pay', rect: { x: 1, y: 2, width: 3, height: 4 } }],
  region: null,
  regions: [],
  held: null,
  anchors: [],
  styleChanges: [],
  styleSeed: null,
};

/** Starts Design Mode for the controller and gives it a one-element selection. */
async function designWithSelection(cdp: FakeCdp, controller: Attached): Promise<void> {
  await controller.send(START);
  cdp.emit('Runtime.bindingCalled', { name: DESIGN_BINDING, payload: JSON.stringify({ state: overlayState, events: [] }), executionContextId: 7 });
  await controller.outputs();
}

const stopCalls = (cdp: FakeCdp) =>
  cdp.sent.filter((entry) => entry.method === 'Runtime.evaluate' && (entry.params as { expression?: string }).expression === 'globalThis.__overdeckDesignOverlay.stop()');

describe('Design Mode lifecycle (PAN-6040 WI-12)', () => {
  it('ends for both viewers when another viewer takes control', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const other = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    await other.outputs();
    await other.send({ type: 'takeControl' });
    const ended = { active: false, ended: { reason: 'control-lost-viewer', message: 'Design Mode ended: another viewer took control of this tab.' } };
    expect(designStates(await controller.outputs())).toEqual([expect.objectContaining(ended)]);
    expect(designStates(await other.outputs())).toEqual([expect.objectContaining(ended)]);
    expect(stopCalls(cdp)).toHaveLength(1);
  });

  it('ends 30 000 ms after the controller disconnects, not before', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId, false);
    await designWithSelection(cdp, controller);
    await watcher.outputs();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await controller.close();
    await vi.advanceTimersByTimeAsync(DESIGN_DISCONNECT_GRACE_MS - 1);
    expect(designStates(await watcher.outputs())).toEqual([]);
    expect(stopCalls(cdp)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(designStates(await watcher.outputs())).toEqual([
      expect.objectContaining({ active: false, ended: expect.objectContaining({ reason: 'disconnected' }) }),
    ]);
    expect(stopCalls(cdp)).toHaveLength(1);
  });

  it('ends with released when the controller releases control', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    await controller.send({ type: 'releaseControl' });
    expect(designStates(await controller.outputs())).toEqual([
      expect.objectContaining({ ended: { reason: 'released', message: 'Design Mode ended: you released control of this tab.' } }),
    ]);
  });

  it('resumes for a viewer that auto-takes control during the grace, with the selection kept', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await controller.close();
    await vi.advanceTimersByTimeAsync(10_000);
    const reloaded = await attach(harness, snapshot.tabId);
    const resumed = designStates(await reloaded.outputs());
    expect(resumed).toEqual([expect.objectContaining({ active: true, selection: overlayState.selection })]);
    await vi.advanceTimersByTimeAsync(DESIGN_DISCONNECT_GRACE_MS);
    expect(designStates(await reloaded.outputs())).toEqual([]);
    expect(stopCalls(cdp)).toHaveLength(0);
  });

  it('resumes for an already-attached viewer that takes control 1 000 ms after the disconnect', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const next = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    await next.outputs();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await controller.close();
    await vi.advanceTimersByTimeAsync(1_000);
    await next.send({ type: 'takeControl' });
    expect(designStates(await next.outputs())).toEqual([expect.objectContaining({ active: true, selection: overlayState.selection })]);
    await vi.advanceTimersByTimeAsync(DESIGN_DISCONNECT_GRACE_MS);
    expect(stopCalls(cdp)).toHaveLength(0);
  });

  it('resumes for the sole remaining viewer when control is restored, with the selection kept', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    await watcher.outputs();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await controller.close();
    await vi.advanceTimersByTimeAsync(CONTROL_RESTORE_DELAY_MS);
    expect(designStates(await watcher.outputs())).toEqual([expect.objectContaining({ active: true, selection: overlayState.selection })]);
    await vi.advanceTimersByTimeAsync(DESIGN_DISCONNECT_GRACE_MS);
    expect(stopCalls(cdp)).toHaveLength(0);
  });

  it('ends with control-lost-agent when an agent claims the tab during the grace', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    await watcher.outputs();
    await controller.close();
    const host = await harness.host();
    await Effect.runPromise(host.claimForAgent(snapshot.tabId, { agentId: 'agent-1', label: 'Work agent' }));
    expect(designStates(await watcher.outputs())).toEqual([
      expect.objectContaining({ ended: { reason: 'control-lost-agent', message: 'Design Mode ended: an agent took control of this tab.' } }),
    ]);
  });

  it('re-injects the overlay after a navigation to a new document, and not after a same-document one', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    const injections = () => cdp.sent.filter((entry) => (entry.params as { expression?: string } | undefined)?.expression === OVERLAY_SOURCE);
    expect(injections()).toHaveLength(1);

    // Same document (pushState): the overlay answers, nothing is injected.
    cdp.reply = (method, params) =>
      method === 'Runtime.evaluate' && String((params as { expression?: string }).expression).endsWith('?.active === true')
        ? { result: { value: true } }
        : undefined;
    page.load('https://a.test/#section', 'A');
    await settle();
    expect(injections()).toHaveLength(1);

    // New document: the context is gone, so the overlay is injected again and started.
    cdp.reply = null;
    cdp.hold = (method, params) =>
      method === 'Runtime.evaluate' && String((params as { expression?: string }).expression).endsWith('?.active === true')
        ? Promise.reject(new Error('Cannot find context with specified id'))
        : undefined;
    page.load('https://a.test/second', 'Second');
    await settle();
    cdp.hold = null;
    expect(injections()).toHaveLength(2);
    const starts = cdp.sent.filter((entry) => String((entry.params as { expression?: string } | undefined)?.expression).includes('.start('));
    expect(starts).toHaveLength(2);

    // The fresh overlay's first state, with its new document id and no selection, reaches the controller.
    const fresh = { ...overlayState, documentId: 'doc_2', selection: [] };
    cdp.emit('Runtime.bindingCalled', { name: DESIGN_BINDING, payload: JSON.stringify({ state: fresh, events: [] }), executionContextId: 7 });
    expect(designStates(await controller.outputs()).at(-1)).toMatchObject({ active: true, documentId: 'doc_2', selection: [] });
  });

  it('drops the session when the tab closes', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    const host = await harness.host();
    await Effect.runPromise(host.closeTab(snapshot.tabId));
    await settle();
    cdp.emit('Runtime.bindingCalled', { name: DESIGN_BINDING, payload: JSON.stringify({ state: overlayState, events: [] }), executionContextId: 7 });
    expect(designStates(await controller.outputs())).toEqual([]);
  });

  it('tells the viewers Design Mode ended when a crash replaces the page (review of 79e353c8)', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    await designWithSelection(cdp, controller);
    page.crash();
    await settle();
    expect(designStates(await controller.outputs())).toContainEqual(
      expect.objectContaining({ active: false, ended: { reason: 'page-replaced', message: 'Design Mode ended: the page was replaced.' } }),
    );
  });
});
