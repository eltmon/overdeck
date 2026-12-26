/**
 * PAN-6446: the one way to virtualize a dashboard list.
 *
 * A thin wrapper over the `Virtualizer` class from `@tanstack/react-virtual`.
 * Calling `useVirtualizer` directly adds a React Compiler skip per file; this
 * hook compiles with none. Two details matter:
 *
 * - The compiler memoizes on arguments, so the virtual items and total size
 *   are read through module-level functions that take the change tick and the
 *   options object. Without them the compiler caches the first read on the
 *   stable `instance` and rows never move after a scroll.
 * - happy-dom and unlaid-out nodes report 0x0 rects and 0 px rows. The hook
 *   ignores 0x0 rect reports (so `initialRect` stands) and keeps the estimate
 *   for a 0 px measurement (so the window never grows to every row).
 *
 * In the left column, findScrollParent finds the Conversations pane.
 * Its header and controls scroll with the rows, so getListElement supplies
 * the list itself as the origin for row offsets.
 *
 * Consumers render rows absolutely positioned (`translateY(item.start)`)
 * inside a `position: relative` box of height `totalSize`, attach
 * `ref={list.measureElement}` and `data-index={item.index}` to each row, and
 * key rows by `item.key`.
 */
import { useLayoutEffect, useState } from 'react';
import {
  Virtualizer,
  defaultRangeExtractor,
  measureElement as defaultMeasureElement,
  observeElementOffset,
  observeElementRect,
  type Range,
  type Rect,
  type VirtualItem,
} from '@tanstack/react-virtual';

export interface UseVirtualListOptions {
  count: number;
  getScrollElement: () => HTMLElement | null;
  estimateSize: (index: number) => number;
  overscan?: number;
  getItemKey?: (index: number) => string | number;
  rangeExtractor?: (range: Range) => number[];
  initialRect?: Rect;
  /**
   * The list's own element, when the scroll element is an ancestor that also
   * holds other content. Offsets are then taken relative to the list's top.
   */
  getListElement?: () => HTMLElement | null;
}

export interface VirtualListHandle {
  virtualItems: VirtualItem[];
  totalSize: number;
  /**
   * First index of the visible range, before overscan: the same `startIndex`
   * a `rangeExtractor` receives (sticky-header consumers need both to agree).
   */
  rangeStart: number;
  measureElement: (el: Element | null) => void;
  scrollToIndex: (index: number, options?: { align?: 'auto' | 'center' | 'end' | 'start' }) => void;
}

type ListVirtualizer = Virtualizer<HTMLElement, Element>;

const DEFAULT_INITIAL_RECT: Rect = { width: 0, height: 800 };

// happy-dom and unlaid-out nodes report 0x0: ignore those so initialRect stands.
function observeRect(instance: ListVirtualizer, cb: (rect: Rect) => void) {
  return observeElementRect(instance, (rect) => {
    if (rect.width > 0 || rect.height > 0) cb(rect);
  });
}

/**
 * The nearest ancestor of `el` (not `el` itself) whose overflow-y scrolls:
 * the element that actually moves when a list that grows with its content
 * is scrolled.
 */
export function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
}

// With getListElement, report how far the list's top has scrolled above the
// scroll element's top (0 while the list starts lower in the viewport).
function observeOffset(instance: ListVirtualizer, cb: (offset: number, isScrolling: boolean) => void) {
  // The attach write is skipped for a list inside an ancestor, so an ancestor that
  // is already scrolled reports its position here.
  const ownList = (instance.options as { getListElement?: () => HTMLElement | null }).getListElement?.();
  if (ownList && instance.scrollElement) {
    const start = instance.scrollElement.getBoundingClientRect().top - ownList.getBoundingClientRect().top;
    if (start > 0) cb(start, false);
  }
  return observeElementOffset(instance, (offset, isScrolling) => {
    const list = (instance.options as { getListElement?: () => HTMLElement | null }).getListElement?.();
    const scroller = instance.scrollElement;
    if (!list || !scroller) {
      cb(offset, isScrolling);
      return;
    }
    cb(Math.max(0, scroller.getBoundingClientRect().top - list.getBoundingClientRect().top), isScrolling);
  });
}

/**
 * The list's top in the scroll element's content coordinates (0 without
 * getListElement): what a list-relative offset must be shifted by to become
 * the scroll element's scrollTop.
 */
function listOrigin(instance: ListVirtualizer): number {
  const list = (instance.options as { getListElement?: () => HTMLElement | null }).getListElement?.();
  const scroller = instance.scrollElement;
  if (!list || !scroller) return 0;
  return list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

// The instances inside `_willUpdate`, which attaches the scroll element.
const attaching = new WeakSet<ListVirtualizer>();

// Writes (scrollToIndex, and virtual-core's measurement corrections, which
// add `adjustments` to the offset it read) go back in the scroll element's
// coordinates, so they agree with observeOffset's list-relative reads.
function scrollTo(offset: number, options: { adjustments?: number; behavior?: ScrollBehavior }, instance: ListVirtualizer) {
  // Attaching writes the list-relative offset back. It is 0 for a list that starts
  // below other content, so the write would scroll that content away (PAN-6396).
  if (attaching.has(instance) && (instance.options as { getListElement?: unknown }).getListElement) return;
  instance.scrollElement?.scrollTo?.({ top: listOrigin(instance) + offset + (options.adjustments ?? 0), behavior: options.behavior });
}

// A 0 px measurement keeps the estimate, so an unlaid-out row never collapses the window.
function measureRow(el: Element, entry: ResizeObserverEntry | undefined, instance: ListVirtualizer): number {
  const size = defaultMeasureElement(el, entry, instance);
  return size > 0 ? size : instance.options.estimateSize(instance.indexFromElement(el));
}

// The compiler memoizes on arguments: tick and options force a fresh read after every change.
function readItems(v: ListVirtualizer, _options: unknown, _tick: number): VirtualItem[] {
  return v.getVirtualItems();
}

function readTotal(v: ListVirtualizer, _options: unknown, _tick: number): number {
  return v.getTotalSize();
}

// Read after readItems, which computes the range.
function readRangeStart(v: ListVirtualizer, _options: unknown, _tick: number): number {
  return v.range?.startIndex ?? 0;
}

export function useVirtualList(options: UseVirtualListOptions): VirtualListHandle {
  const [tick, setTick] = useState(0);
  const fullOptions = {
    observeElementRect: observeRect,
    observeElementOffset: observeOffset,
    scrollToFn: scrollTo,
    measureElement: measureRow,
    rangeExtractor: defaultRangeExtractor,
    initialRect: DEFAULT_INITIAL_RECT,
    overscan: 6,
    ...options,
    onChange: () => {
      setTick((t) => t + 1);
    },
  };
  const [instance] = useState(() => new Virtualizer<HTMLElement, Element>(fullOptions));
  instance.setOptions(fullOptions);
  useLayoutEffect(() => instance._didMount(), [instance]);
  useLayoutEffect(() => {
    attaching.add(instance);
    instance._willUpdate();
    attaching.delete(instance);
  });
  const virtualItems = readItems(instance, fullOptions, tick);
  return {
    virtualItems,
    totalSize: readTotal(instance, fullOptions, tick),
    rangeStart: readRangeStart(instance, fullOptions, tick),
    measureElement: instance.measureElement,
    scrollToIndex: (index, opts) => instance.scrollToIndex(index, opts),
  };
}
