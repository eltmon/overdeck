// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
// upstream: apps/desktop/src/preview/AnnotationIds.ts @ 0ac6e29b50
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/element-grab/grab-guest-element-context-script.ts @ 7ea5734d99f
//
// PAN-6040 (browser P4, WI-5): what the overlay has picked. Element ids,
// outlines, labels, region boxes and note anchors. From t3code: the id
// source, `rectFromDomRect`, `normalizeRect`, `isUsableRect`, `unionRects`,
// `createBox`, `positionBox`, `visibleElementRect`, `createLabel` and
// `updateSelectedVisual`. From Orca: `getStableClasses`, `looksHashy` and
// `containsSecret`, which shape the label (D-11: `tag#id.class1.class2`, the
// id only when not secret-looking, at most two stable classes, 80 chars).
// Adaptations: every element the overlay reports (hover, held, selected,
// noted) gets one id per document from a WeakMap, so a hovered element keeps
// its id when it is clicked; `unionRects` takes the padding from the caller.
import type { BrowserDesignRect } from '@overdeck/contracts';

import { OVERLAY_ATTRIBUTE } from './styles';

export const MAX_SELECTED_ELEMENTS = 32;
export const MAX_REGIONS = 20;
export const MAX_ANCHORS = 200;
export const LABEL_MAX_LENGTH = 80;

/** Per-load nonces avoid draft ID collisions; getRandomValues works on plain HTTP. */
export function createAnnotationIdSource(): (prefix: string) => string {
  const pageLoad = Array.from(crypto.getRandomValues(new Uint32Array(2)), (part) =>
    part.toString(36),
  ).join('');
  let sequence = 0;
  return (prefix) => {
    sequence += 1;
    return `${prefix}_${pageLoad}_${sequence.toString(36)}`;
  };
}

export const rectFromDomRect = (rect: DOMRect): BrowserDesignRect => ({
  x: rect.left,
  y: rect.top,
  width: rect.width,
  height: rect.height,
});

export const normalizeRect = (
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): BrowserDesignRect => ({
  x: Math.min(startX, endX),
  y: Math.min(startY, endY),
  width: Math.abs(endX - startX),
  height: Math.abs(endY - startY),
});

export const isUsableRect = (rect: BrowserDesignRect): boolean => rect.width >= 3 && rect.height >= 3;

export function unionRects(
  rects: ReadonlyArray<BrowserDesignRect>,
  padding = 0,
): BrowserDesignRect | null {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  // The host clips to the captured viewport; clipping here would lose offscreen bounds.
  return {
    x: left - padding,
    y: top - padding,
    width: right - left + padding * 2,
    height: bottom - top + padding * 2,
  };
}

// ── Labels (Orca getStableClasses; t3code describeRawElement) ────────────

const SECRET_PATTERNS = [
  'access_token',
  'auth_token',
  'api_key',
  'apikey',
  'client_secret',
  'oauth_state',
  'x-amz-',
  'session_id',
  'sessionid',
  'csrf',
  'secret',
  'password',
  'passwd',
];

function containsSecret(value: string): boolean {
  const lower = value.toLowerCase();
  return SECRET_PATTERNS.some((pattern) => lower.includes(pattern));
}

function looksHashy(value: string): boolean {
  return /^[A-Za-z0-9_-]{12,}$/.test(value) && /\d/.test(value) && /[A-Z]/.test(value);
}

function getStableClasses(el: Element, maxCount: number): string[] {
  if (!el.classList) return [];
  const result: string[] = [];
  for (let i = 0; i < el.classList.length && result.length < maxCount; i++) {
    const cls = el.classList[i];
    if (!cls || cls.length > 60 || containsSecret(cls)) continue;
    if (/^css-[a-z0-9]+$/i.test(cls) || looksHashy(cls)) continue;
    result.push(cls);
  }
  return result;
}

/** `tag#id.class1.class2`, cut to 80 characters (D-11). */
export function describeElement(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const id = element.id && !containsSecret(element.id) ? `#${element.id}` : '';
  const classes = getStableClasses(element, 2)
    .map((name) => `.${name}`)
    .join('');
  return `${tag}${id}${classes}`.slice(0, LABEL_MAX_LENGTH);
}

// ── Boxes and labels ──────────────────────────────────────────────────────

export function createBox(doc: Document, kind: 'hover' | 'selected' | 'region' | 'marquee'): HTMLDivElement {
  const node = doc.createElement('div');
  node.setAttribute(OVERLAY_ATTRIBUTE, '');
  node.className = 'box';
  node.dataset.kind = kind;
  return node;
}

export function createLabel(doc: Document, kind: 'hover' | 'selected'): HTMLDivElement {
  const label = doc.createElement('div');
  label.setAttribute(OVERLAY_ATTRIBUTE, '');
  label.className = 'label';
  label.dataset.kind = kind;
  return label;
}

export function positionBox(node: HTMLElement, rect: BrowserDesignRect): void {
  if (rect.width <= 0 || rect.height <= 0) {
    node.style.display = 'none';
    return;
  }
  node.style.display = 'block';
  node.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
  node.style.width = `${rect.width}px`;
  node.style.height = `${rect.height}px`;
}

/** The part of the element not clipped by the viewport or an overflow ancestor. */
export function visibleElementRect(element: Element): BrowserDesignRect {
  const doc = element.ownerDocument;
  const win = doc.defaultView as Window;
  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(doc.documentElement.clientWidth || win.innerWidth, rect.right);
  let bottom = Math.min(doc.documentElement.clientHeight || win.innerHeight, rect.bottom);
  if (win.getComputedStyle(element).position !== 'fixed') {
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor === doc.body || ancestor === doc.documentElement) break;
      const style = win.getComputedStyle(ancestor);
      const bounds = ancestor.getBoundingClientRect();
      const clipLeft = bounds.left + ancestor.clientLeft;
      const clipTop = bounds.top + ancestor.clientTop;
      if (style.overflowX !== 'visible') {
        left = Math.max(left, clipLeft);
        right = Math.min(right, clipLeft + ancestor.clientWidth);
      }
      if (style.overflowY !== 'visible') {
        top = Math.max(top, clipTop);
        bottom = Math.min(bottom, clipTop + ancestor.clientHeight);
      }
    }
  }
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** Draws an element's outline and label, or hides them when it left the DOM or the view. */
export function paintElement(element: Element | null, outline: HTMLElement, label: HTMLElement): void {
  if (!element || !element.isConnected) {
    outline.style.display = 'none';
    label.style.display = 'none';
    return;
  }
  const rect = visibleElementRect(element);
  positionBox(outline, rect);
  if (rect.width === 0 || rect.height === 0) {
    label.style.display = 'none';
    return;
  }
  label.textContent = describeElement(element);
  label.style.display = 'block';
  label.style.transform = `translate(${Math.max(4, rect.x)}px, ${Math.max(4, rect.y - 22)}px)`;
}

// ── Element ids ───────────────────────────────────────────────────────────

export interface ElementIds {
  idFor(element: Element): string;
  elementFor(id: string): Element | null;
}

/**
 * One id per element for one Design Mode session; lookups answer only connected elements.
 * The id-to-element map holds strong references (the overlay targets ES2020, which has no
 * weak references); it lives only as long as the session, and looking up a detached element
 * drops it.
 */
export function createElementIds(nextId: (prefix: string) => string): ElementIds {
  const ids = new WeakMap<Element, string>();
  const elements = new Map<string, Element>();
  return {
    idFor(element) {
      let id = ids.get(element);
      if (!id) {
        id = nextId('el');
        ids.set(element, id);
        elements.set(id, element);
      }
      return id;
    },
    elementFor(id) {
      const element = elements.get(id) ?? null;
      if (element && !element.isConnected) elements.delete(id);
      return element?.isConnected ? element : null;
    },
  };
}

// ── Selection ─────────────────────────────────────────────────────────────

export interface SelectedElement {
  readonly id: string;
  readonly element: Element;
  readonly outline: HTMLDivElement;
  readonly label: HTMLDivElement;
}

export interface SelectedRegion {
  readonly id: string;
  readonly rect: BrowserDesignRect;
  readonly box: HTMLDivElement;
}

export interface Selection {
  readonly elements: ReadonlyArray<SelectedElement>;
  readonly regions: ReadonlyArray<SelectedRegion>;
  has(element: Element): boolean;
  /** Adds the element; answers false when it is already selected or the selection is full. */
  add(element: Element): boolean;
  /** Click: replace the selection with the element. Shift/Ctrl/Cmd-click: toggle it in. */
  select(element: Element, additive: boolean): void;
  addRegion(rect: BrowserDesignRect): SelectedRegion | null;
  /** Removes the element or region with this id; answers whether one was removed. */
  remove(id: string): boolean;
  clear(): void;
  /** Repositions every outline; drops elements that left the DOM. Answers the dropped ids. */
  repaint(): string[];
}

export function createSelection(
  doc: Document,
  root: HTMLElement,
  ids: ElementIds,
  nextId: (prefix: string) => string,
  onRemove: (element: Element) => void,
): Selection {
  const elements: SelectedElement[] = [];
  const regions: SelectedRegion[] = [];

  const removeAt = (index: number): void => {
    const [target] = elements.splice(index, 1);
    if (!target) return;
    target.outline.remove();
    target.label.remove();
    onRemove(target.element);
  };

  const selection: Selection = {
    elements,
    regions,
    has: (element) => elements.some((target) => target.element === element),
    add(element) {
      if (selection.has(element) || elements.length >= MAX_SELECTED_ELEMENTS) return false;
      const target: SelectedElement = {
        id: ids.idFor(element),
        element,
        outline: createBox(doc, 'selected'),
        label: createLabel(doc, 'selected'),
      };
      elements.push(target);
      root.append(target.outline, target.label);
      paintElement(element, target.outline, target.label);
      return true;
    },
    select(element, additive) {
      const index = elements.findIndex((target) => target.element === element);
      if (additive) {
        if (index !== -1) removeAt(index);
        else selection.add(element);
        return;
      }
      for (let i = elements.length - 1; i >= 0; i -= 1) {
        if (elements[i]!.element !== element) removeAt(i);
      }
      selection.add(element);
    },
    addRegion(rect) {
      if (regions.length >= MAX_REGIONS) return null;
      const region: SelectedRegion = { id: nextId('rg'), rect, box: createBox(doc, 'region') };
      regions.push(region);
      positionBox(region.box, rect);
      root.appendChild(region.box);
      return region;
    },
    remove(id) {
      const index = elements.findIndex((target) => target.id === id);
      if (index !== -1) {
        removeAt(index);
        return true;
      }
      const regionIndex = regions.findIndex((region) => region.id === id);
      if (regionIndex === -1) return false;
      const [region] = regions.splice(regionIndex, 1);
      region?.box.remove();
      return true;
    },
    clear() {
      for (let i = elements.length - 1; i >= 0; i -= 1) removeAt(i);
      for (const region of regions.splice(0)) region.box.remove();
    },
    repaint() {
      const dropped: string[] = [];
      for (let i = elements.length - 1; i >= 0; i -= 1) {
        const target = elements[i]!;
        if (!target.element.isConnected) {
          dropped.push(target.id);
          removeAt(i);
        } else {
          paintElement(target.element, target.outline, target.label);
        }
      }
      return dropped;
    },
  };
  return selection;
}

// ── Note anchors ──────────────────────────────────────────────────────────

interface NotedTarget {
  readonly elements: ReadonlyArray<Element>;
  readonly regions: ReadonlyArray<BrowserDesignRect>;
}

export interface NoteAnchors {
  mark(noteId: string, elements: ReadonlyArray<Element>, regions: ReadonlyArray<BrowserDesignRect>): void;
  unmark(noteId: string): void;
  /** Each note's first element (or region) rect; null when its element left the DOM. */
  snapshot(): Array<{ noteId: string; rect: BrowserDesignRect | null }>;
}

export function createNoteAnchors(): NoteAnchors {
  const noted = new Map<string, NotedTarget>();
  return {
    mark(noteId, elements, regions) {
      noted.delete(noteId);
      noted.set(noteId, { elements, regions });
      while (noted.size > MAX_ANCHORS) noted.delete(noted.keys().next().value as string);
    },
    unmark(noteId) {
      noted.delete(noteId);
    },
    snapshot() {
      return Array.from(noted, ([noteId, target]) => {
        if (target.elements.length > 0) {
          const element = target.elements[0];
          return {
            noteId,
            rect: element?.isConnected ? rectFromDomRect(element.getBoundingClientRect()) : null,
          };
        }
        return { noteId, rect: target.regions[0] ?? null };
      });
    },
  };
}
