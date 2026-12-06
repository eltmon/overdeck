// PAN-6040: shared fixtures for the overlay tests. happy-dom has no layout and no
// elementsFromPoint, so elements get explicit rects and hit-testing reads those rects.
import type { BrowserDesignTheme } from '@overdeck/contracts';

export const THEME: BrowserDesignTheme = { ring: '#2563eb', ringForeground: '#ffffff', labelFont: 'monospace' };

type Rect = { x: number; y: number; width: number; height: number };

const rects = new Map<Element, Rect>();

const hits = (x: number, y: number) =>
  Array.from(rects.entries())
    .filter(([, r]) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height)
    .map(([element]) => element);

/** Gives the element a viewport rect; topmost-first hit-testing follows placement order. */
export function place<E extends Element>(element: E, x: number, y: number, width = 40, height = 20): E {
  rects.set(element, { x, y, width, height });
  element.getBoundingClientRect = () =>
    ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;
  return element;
}

/** Installs rect-based `elementsFromPoint` on the document (and on open shadow roots via `placeInShadow`). */
export function resetLayout(): void {
  rects.clear();
  document.elementsFromPoint = (x: number, y: number) =>
    hits(x, y)
      .filter((element) => element.isConnected && element.getRootNode() === document)
      .reverse();
}

/** Hit-testing inside an open shadow root lists only that root's own elements. */
export function enableShadowHitTesting(root: ShadowRoot): void {
  (root as ShadowRoot & { elementsFromPoint: Document['elementsFromPoint'] }).elementsFromPoint = (x, y) =>
    hits(x, y)
      .filter((element) => element.getRootNode() === root)
      .reverse();
}

export function addButton(id: string, x: number, y: number, width = 40, height = 20): HTMLButtonElement {
  const button = document.createElement('button');
  button.id = id;
  button.textContent = id;
  document.body.appendChild(button);
  return place(button, x, y, width, height);
}

export const center = (element: Element) => {
  const rect = rects.get(element)!;
  return { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
};

/** A full left click: pointer and mouse down/up, then click. */
export function press(element: Element, init: PointerEventInit = {}): void {
  const options = { bubbles: true, cancelable: true, composed: true, button: 0, ...center(element), ...init };
  element.dispatchEvent(new PointerEvent('pointerdown', options));
  element.dispatchEvent(new PointerEvent('pointerup', options));
  element.dispatchEvent(new MouseEvent('mousedown', options));
  element.dispatchEvent(new MouseEvent('mouseup', options));
  element.dispatchEvent(new MouseEvent('click', options));
}

export function hover(element: Element): void {
  element.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, composed: true, ...center(element) }));
}

/** A drag from one viewport point to another, dispatched on the body. */
export function drag(from: { x: number; y: number }, to: { x: number; y: number }): void {
  const at = (type: string, point: { x: number; y: number }) =>
    document.body.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: point.x, clientY: point.y }),
    );
  at('pointerdown', from);
  at('pointermove', to);
  at('pointerup', to);
}

export function rightClick(element: Element): void {
  const options = { bubbles: true, cancelable: true, button: 2, ...center(element) };
  element.dispatchEvent(new PointerEvent('pointerdown', options));
  element.dispatchEvent(new MouseEvent('contextmenu', options));
}

export const overlayHosts = () => document.querySelectorAll('[data-overdeck-design]');
