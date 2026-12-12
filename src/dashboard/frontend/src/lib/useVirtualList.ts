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
 * Consumers render rows absolutely positioned (`translateY(item.start)`)
 * inside a `position: relative` box of height `totalSize`, attach
 * `ref={list.measureElement}` and `data-index={item.index}` to each row, and
 * key rows by `item.key`.
 */
import { useLayoutEffect, useState } from 'react';
import {
  Virtualizer,
  defaultRangeExtractor,
  elementScroll,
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
    observeElementOffset,
    scrollToFn: elementScroll,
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
    instance._willUpdate();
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
