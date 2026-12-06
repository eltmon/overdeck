import type { BrowserViewerOutput } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { inactiveDesignState } from '../design/design-session.js';
import { captureElements, DesignSelectionGoneError, ELEMENT_CONTEXT_TIMEOUT_MS, grabElements } from '../design/element-capture.js';
import type { ServerTab, ViewerHandle } from '../host-types.js';
import { FakeCdp } from './browser-host-fakes.js';

// PAN-6040 (WI-13, D-6): element context across the overlay's world and the page's world.

const raw = (id: string) => ({
  page: {
    sanitizedUrl: 'https://shop.example/cart',
    title: 'Cart',
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    capturedAt: '2026-12-05T21:00:00.000Z',
  },
  target: {
    tagName: 'button',
    selector: `#${id}`,
    textSnippet: 'Checkout',
    htmlSnippet: `<button id="${id}">Checkout</button>`,
    attributes: { id },
    accessibility: { role: 'button', accessibleName: 'Checkout', ariaLabel: null, ariaLabelledBy: null },
    rectViewport: { x: 1, y: 2, width: 120, height: 32 },
    rectPage: { x: 1, y: 2, width: 120, height: 32 },
    computedStyles: { display: 'block' },
    reactComponents: null,
    sourceFile: null,
  },
  nearbyText: [],
  ancestorPath: ['main'],
});

const PAGE_WORLD = {
  componentName: 'CheckoutButton',
  stack: [{ functionName: 'CheckoutButton', fileName: 'src/Cart.tsx', lineNumber: 12, columnNumber: 5 }],
  reactComponents: '<Cart> <CheckoutButton>',
  sourceFile: null,
};

function fakeTab(options: { readonly pageWorld?: 'answers' | 'hangs' } = {}) {
  const cdp = new FakeCdp();
  cdp.reply = (method, params) => {
    const p = (params ?? {}) as { expression?: string; returnByValue?: boolean; objectId?: string };
    if (method === 'Runtime.evaluate' && p.returnByValue === true) {
      const id = /elementFor\("([^"]+)"\)/.exec(p.expression ?? '')?.[1] ?? '';
      return { result: { value: id === 'el_gone' ? null : raw(id) } };
    }
    if (method === 'Runtime.evaluate') return { result: { objectId: 'iso-1' } };
    if (method === 'DOM.describeNode') return { node: { backendNodeId: 42 } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'main-1' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: PAGE_WORLD } };
    return undefined;
  };
  if (options.pageWorld === 'hangs') cdp.hold = (method) => (method === 'Runtime.callFunctionOn' ? new Promise(() => {}) : undefined);
  const state = inactiveDesignState({ active: true });
  const tab = {
    cdp,
    page: { url: () => 'https://shop.example/cart?step=2' },
    design: {
      active: true,
      tool: 'grab',
      theme: { ring: '#000', ringForeground: '#fff', labelFont: 'monospace' },
      contextId: 7,
      state: { ...state, selection: [{ id: 'el_1', label: 'button#el_1.btn', rect: { x: 0, y: 0, width: 1, height: 1 } }] },
      graceTimer: null,
    },
  } as unknown as ServerTab;
  return { cdp, tab };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('element capture (PAN-6040 WI-13)', () => {
  it('merges the isolated-world context with the page-world React data, clamped', async () => {
    const { cdp, tab } = fakeTab();
    const [payload] = await captureElements(tab, ['el_1']);
    expect(payload!.page.sanitizedUrl).toBe('https://shop.example/cart');
    expect(payload!.target).toMatchObject({
      selector: '#el_1',
      componentName: 'CheckoutButton',
      reactComponents: '<Cart> <CheckoutButton>',
      source: { functionName: 'CheckoutButton', fileName: 'src/Cart.tsx', lineNumber: 12, columnNumber: 5 },
    });
    // D-6: the element moved to the main world by node, then the handles were released.
    expect(cdp.methods()).toEqual(
      expect.arrayContaining(['DOM.describeNode', 'DOM.resolveNode', 'Runtime.callFunctionOn', 'Runtime.releaseObject']),
    );
    expect(cdp.sent.find((entry) => entry.method === 'DOM.resolveNode')!.params).toEqual({ backendNodeId: 42 });
  });

  it('keeps the isolated-world fields with a null component when the page world exceeds 5000 ms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { tab } = fakeTab({ pageWorld: 'hangs' });
    const capturing = captureElements(tab, ['el_1']);
    await vi.advanceTimersByTimeAsync(ELEMENT_CONTEXT_TIMEOUT_MS);
    const [payload] = await capturing;
    expect(payload!.target).toMatchObject({ selector: '#el_1', componentName: null, source: null, stack: [] });
  });

  it('fails with DesignSelectionGoneError for an element that left the page', async () => {
    const { tab } = fakeTab();
    await expect(captureElements(tab, ['el_gone'])).rejects.toBeInstanceOf(DesignSelectionGoneError);
  });

  it('pushes designGrab text for one element, and a numbered list for two', async () => {
    const { tab } = fakeTab();
    const pushed: BrowserViewerOutput[] = [];
    const viewer = { id: 'v1', canOperate: true, push: (output: BrowserViewerOutput) => pushed.push(output), selectMenu: null } as unknown as ViewerHandle;
    await grabElements(tab, viewer, ['el_1']);
    expect(pushed[0]).toMatchObject({ type: 'designGrab', ids: ['el_1'], label: 'button#el_1.btn' });
    const one = (pushed[0] as Extract<BrowserViewerOutput, { type: 'designGrab' }>).text;
    expect(one.startsWith('Attached browser context from https://shop.example/cart')).toBe(true);
    expect(one).toContain('React: <Cart> <CheckoutButton>');
    await grabElements(tab, viewer, ['el_1', 'el_2']);
    const two = (pushed[1] as Extract<BrowserViewerOutput, { type: 'designGrab' }>).text;
    expect(two.split('\n')[0]).toBe('Attached browser context (2 elements) from https://shop.example/cart');
    expect(two).toContain('[1] <button>');
    expect(two).toContain('[2] <button>');
  });
});
