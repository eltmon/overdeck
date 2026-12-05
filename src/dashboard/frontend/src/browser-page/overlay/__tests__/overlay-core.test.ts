import type { BrowserDesignTheme } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDesignOverlay, OVERLAY_BINDING, OVERLAY_GLOBAL, type DesignOverlay } from '../index';
import { describeElement } from '../selection';

// PAN-6040 (WI-5): the in-page overlay host and the Select tool. happy-dom has no layout and
// no elementsFromPoint, so each test gives its elements rects and hit-tests by those rects.

const THEME: BrowserDesignTheme = { ring: '#2563eb', ringForeground: '#ffffff', labelFont: 'monospace' };

const rects = new Map<Element, { x: number; y: number; width: number; height: number }>();

function place<E extends Element>(element: E, x: number, y: number, width = 40, height = 20): E {
  rects.set(element, { x, y, width, height });
  element.getBoundingClientRect = () =>
    ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;
  return element;
}

function addButton(id: string, x: number, y: number): HTMLButtonElement {
  const button = document.createElement('button');
  button.id = id;
  button.textContent = id;
  document.body.appendChild(button);
  return place(button, x, y);
}

const center = (element: Element) => {
  const rect = rects.get(element)!;
  return { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
};

function press(element: Element, init: PointerEventInit = {}): void {
  const point = center(element);
  const options = { bubbles: true, cancelable: true, composed: true, button: 0, ...point, ...init };
  element.dispatchEvent(new PointerEvent('pointerdown', options));
  element.dispatchEvent(new PointerEvent('pointerup', options));
  element.dispatchEvent(new MouseEvent('mousedown', options));
  element.dispatchEvent(new MouseEvent('mouseup', options));
  element.dispatchEvent(new MouseEvent('click', options));
}

function hover(element: Element): void {
  element.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, composed: true, ...center(element) }));
}

const overlayHosts = () => document.querySelectorAll('[data-overdeck-design]');

describe('Design Mode overlay core (PAN-6040 WI-5)', () => {
  let overlay: DesignOverlay;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    rects.clear();
    document.elementsFromPoint = (x: number, y: number) =>
      Array.from(rects.entries())
        .filter(([element, r]) => element.isConnected && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height)
        .map(([element]) => element)
        .reverse();
    overlay = createDesignOverlay();
  });

  afterEach(() => {
    overlay.stop();
    delete (globalThis as Record<string, unknown>)[OVERLAY_BINDING];
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  const start = (tool: 'select' | 'grab' | 'draw' = 'select') =>
    overlay.start({ tool, theme: THEME, allowUntrustedEvents: true });

  it('installs one global per world', () => {
    expect((globalThis as Record<string, unknown>)[OVERLAY_GLOBAL]).toMatchObject({ version: 1, active: false });
  });

  it('start adds one host with a closed shadow root; stop removes it and every listener', () => {
    const sheetsBefore = document.adoptedStyleSheets.length;
    start();
    const hosts = overlayHosts();
    expect(hosts).toHaveLength(1);
    expect((hosts[0] as HTMLElement).shadowRoot).toBeNull();
    expect(document.documentElement.getAttribute('data-overdeck-design-tool')).toBe('select');
    expect(document.adoptedStyleSheets.length).toBe(sheetsBefore + 1);
    expect((hosts[0] as HTMLElement).style.getPropertyValue('--od-ring')).toBe('#2563eb');

    overlay.stop();
    expect(overlayHosts()).toHaveLength(0);
    expect(document.documentElement.hasAttribute('data-overdeck-design-tool')).toBe(false);
    expect(document.adoptedStyleSheets.length).toBe(sheetsBefore);
    expect(overlay.active).toBe(false);

    const button = addButton('after', 10, 10);
    const onClick = vi.fn();
    button.addEventListener('click', onClick);
    press(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('a click selects the element and the page click listener never fires', () => {
    const button = addButton('pay', 10, 10);
    const pageListener = vi.fn();
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
      button.addEventListener(type, pageListener);
      document.addEventListener(type, pageListener);
    }
    start();
    press(button);
    expect(pageListener).not.toHaveBeenCalled();
    const state = overlay.drain().state!;
    expect(state.selection.map((target) => target.label)).toEqual(['button#pay']);
    expect(state.selection[0]!.rect).toEqual({ x: 10, y: 10, width: 40, height: 20 });
    expect(overlay.elementFor(state.selection[0]!.id)).toBe(button);
  });

  it('a plain click replaces the selection; Shift-, Ctrl- and Cmd-click toggle', () => {
    const a = addButton('a', 0, 0);
    const b = addButton('b', 100, 0);
    const c = addButton('c', 200, 0);
    start();
    press(a);
    press(b, { shiftKey: true });
    press(c, { ctrlKey: true });
    expect(overlay.drain().state!.selection.map((t) => t.label)).toEqual(['button#a', 'button#b', 'button#c']);
    press(a, { metaKey: true });
    expect(overlay.drain().state!.selection.map((t) => t.label)).toEqual(['button#b', 'button#c']);
    press(a);
    expect(overlay.drain().state!.selection.map((t) => t.label)).toEqual(['button#a']);
  });

  it('refuses a 33rd selected element', () => {
    const buttons = Array.from({ length: 33 }, (_, i) => addButton(`b${i}`, i * 50, 0));
    start();
    for (const button of buttons) press(button, { shiftKey: true });
    const selection = overlay.drain().state!.selection;
    expect(selection).toHaveLength(32);
    expect(selection.at(-1)!.label).toBe('button#b31');
  });

  it('labels an element tag#id.class1.class2', () => {
    const button = document.createElement('button');
    button.id = 'pay';
    button.className = 'btn primary x';
    expect(describeElement(button)).toBe('button#pay.btn.primary');
    const secret = document.createElement('div');
    secret.id = 'csrf-token';
    secret.className = 'css-1x2y3z card sc8HfKq2LmNpQ9';
    expect(describeElement(secret)).toBe('div.card');
  });

  it('hover reports the element under the pointer with its label', () => {
    const button = addButton('pay', 10, 10);
    button.className = 'btn primary x';
    start();
    hover(button);
    expect(overlay.drain().state!.hover).toMatchObject({ label: 'button#pay.btn.primary' });
    overlay.setTool('draw');
    expect(overlay.drain().state!.hover).toBeNull();
  });

  it('sends one state batch per animation frame through the binding', () => {
    const binding = vi.fn();
    (globalThis as Record<string, unknown>)[OVERLAY_BINDING] = binding;
    const a = addButton('a', 0, 0);
    const b = addButton('b', 100, 0);
    start();
    hover(a);
    press(a);
    press(b, { shiftKey: true });
    expect(binding).not.toHaveBeenCalled();
    vi.advanceTimersToNextFrame();
    expect(binding).toHaveBeenCalledTimes(1);
    const batch = JSON.parse(binding.mock.calls[0]![0] as string);
    expect(batch.events).toEqual([]);
    expect(batch.state.selection).toHaveLength(2);
    expect(batch.state.tool).toBe('select');
    vi.advanceTimersByTime(500);
    expect(binding).toHaveBeenCalledTimes(1);
  });

  it('re-sends the full state when started again while active', () => {
    const binding = vi.fn();
    (globalThis as Record<string, unknown>)[OVERLAY_BINDING] = binding;
    const a = addButton('a', 0, 0);
    start();
    press(a);
    vi.advanceTimersToNextFrame();
    overlay.start({ tool: 'grab', theme: THEME });
    vi.advanceTimersToNextFrame();
    expect(binding).toHaveBeenCalledTimes(2);
    const batch = JSON.parse(binding.mock.calls[1]![0] as string);
    expect(batch.state.tool).toBe('grab');
    expect(batch.state.selection).toHaveLength(1);
    expect(overlayHosts()).toHaveLength(1);
  });

  it('markNoted reports the element rect as an anchor, and null after it leaves the DOM', async () => {
    const a = addButton('noted', 5, 6);
    start();
    press(a);
    const id = overlay.drain().state!.selection[0]!.id;
    overlay.markNoted('note-1', [id], []);
    expect(overlay.drain().state!.anchors).toEqual([{ noteId: 'note-1', rect: { x: 5, y: 6, width: 40, height: 20 } }]);
    a.remove();
    await Promise.resolve();
    const state = overlay.drain().state!;
    expect(state.anchors).toEqual([{ noteId: 'note-1', rect: null }]);
    expect(state.selection).toEqual([]);
    overlay.unmarkNoted('note-1');
    expect(overlay.drain().state!.anchors).toEqual([]);
  });

  it('deselect and clear drop elements; unionRect spans the selection', () => {
    const a = addButton('a', 0, 0);
    const b = addButton('b', 100, 50);
    start();
    press(a);
    press(b, { shiftKey: true });
    const [first, second] = overlay.drain().state!.selection;
    expect(overlay.unionRect([first!.id, second!.id], [])).toEqual({ x: 0, y: 0, width: 140, height: 70 });
    overlay.deselect(first!.id);
    expect(overlay.drain().state!.selection.map((t) => t.id)).toEqual([second!.id]);
    overlay.clear();
    expect(overlay.drain().state!.selection).toEqual([]);
    expect(overlay.unionRect([], [])).toBeNull();
  });

  it('ignores untrusted events unless allowed, but still keeps them from the page', () => {
    const button = addButton('trusted', 10, 10);
    const pageListener = vi.fn();
    button.addEventListener('click', pageListener);
    overlay.start({ tool: 'select', theme: THEME });
    press(button);
    expect(pageListener).not.toHaveBeenCalled();
    expect(overlay.drain().state!.selection).toEqual([]);
  });

  it('lets presses through to the page with the draw tool', () => {
    const button = addButton('draw', 10, 10);
    const pageListener = vi.fn();
    button.addEventListener('click', pageListener);
    start('draw');
    press(button);
    expect(pageListener).toHaveBeenCalledTimes(1);
    expect(overlay.drain().state!.selection).toEqual([]);
  });

  it('prepareCapture resolves after two frames and endCapture restores', async () => {
    start();
    let done = false;
    const prepared = overlay.prepareCapture('clean').then(() => {
      done = true;
    });
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
    expect(done).toBe(false);
    vi.advanceTimersToNextFrame();
    await prepared;
    expect(done).toBe(true);
    expect((overlayHosts()[0] as HTMLElement).style.visibility).toBe('hidden');
    const ended = overlay.endCapture();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    await ended;
    expect((overlayHosts()[0] as HTMLElement).style.visibility).toBe('');
  });
});
