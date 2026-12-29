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
 * A list that reaches its end stays there while its rows get their real
 * heights (PAN-7537). Rows are estimated until they are drawn, so the end moves
 * away while a scroll goes to it. "On the end" is therefore the end now, or the
 * one the list had when the scroll was asked for or last moved. Only a first
 * measurement keeps the end: a row that grows later, and rows that are added,
 * move nothing. For this the hook sets virtual-core's
 * `shouldAdjustScrollPositionOnItemSizeChange` and repeats the library's own
 * rule in it (`shouldAdjust`).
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
  type VirtualizerOptions,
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

interface EndRecord {
  /** The ends the list had when the scroll was asked for. Empty at rest. */
  asked: number[];
  /** The end at the last scroll event. */
  seen: number;
  /** The row count these ends belong to. */
  count: number;
  /** Rows got their first height on the end: `keepEnd` moves the list once they are laid out. */
  hold: boolean;
}

const records = new WeakMap<ListVirtualizer, EndRecord>();

function endOf(scroller: HTMLElement): number {
  return scroller.scrollHeight - scroller.clientHeight;
}

/** The record of the current rows: a new one when there is none, or when the count changed. */
function recordOf(instance: ListVirtualizer, scroller: HTMLElement): EndRecord {
  const known = records.get(instance);
  if (known?.count === instance.options.count) return known;
  const record = { asked: [], seen: endOf(scroller), count: instance.options.count, hold: false };
  records.set(instance, record);
  return record;
}

function isOnEnd(instance: ListVirtualizer): boolean {
  const record = records.get(instance);
  const scroller = instance.scrollElement;
  // At 0 the list may fit its box, and it must not jump down when it outgrows it.
  if (!record || !scroller || record.count !== instance.options.count || scroller.scrollTop <= 0) return false;
  const end = endOf(scroller);
  // Safari reports a scrollTop beyond the end while it bounces.
  const top = Math.min(scroller.scrollTop, end);
  return [end, record.seen, ...record.asked].some((known) => Math.abs(top - known) <= 1);
}

function goToEnd(scroller: HTMLElement): void {
  scroller.scrollTop = scroller.scrollHeight;
}

/** Runs before virtual-core hears of the scroll event: that clears `scrollDirection` at rest. */
function followScroll(instance: ListVirtualizer, isScrolling: boolean): void {
  const scroller = instance.scrollElement;
  if (!scroller) return;
  const record = recordOf(instance, scroller);
  if (isScrolling) {
    if (record.asked.length === 0) record.asked = [endOf(scroller)];
  } else {
    // An animated scroll rests on the end it was asked for, which is a former one by now.
    if (instance.scrollDirection === 'forward' && isOnEnd(instance)) goToEnd(scroller);
    record.asked = [];
  }
  record.seen = endOf(scroller);
}

// Each of these may ask for a new scroll while one still runs. The browser may work
// with the end of the frame before, so both ends count.
const ASKS_FOR_SCROLL = ['wheel', 'touchmove', 'keydown'];

function observeRequests(instance: ListVirtualizer): () => void {
  const scroller = instance.scrollElement;
  if (!scroller) return () => {};
  const asked = () => {
    const record = recordOf(instance, scroller);
    record.asked = [record.seen, endOf(scroller)];
  };
  for (const type of ASKS_FOR_SCROLL) scroller.addEventListener(type, asked, { passive: true });
  return () => {
    for (const type of ASKS_FOR_SCROLL) scroller.removeEventListener(type, asked);
  };
}

/** virtual-core asks this before it moves the scroll position for a row that changed its size. */
function shouldAdjust(item: VirtualItem, _delta: number, v: ListVirtualizer): boolean {
  const record = records.get(v);
  const first = !v.itemSizeCache.has(item.key);
  if (record && (record.hold || (first && isOnEnd(v)))) {
    record.hold = true;
    return false;
  }
  if (!first) records.delete(v); // the list grows for another reason
  // The library's own rule, which a list that sets this function loses: `defaultShouldAdjust`
  // in `resizeItem` of virtual-core 3.22.2. Compare them when the library is updated. (It also
  // takes a row that comes back into the range as first, which it does not tell this function.)
  const offset = v.scrollOffset ?? 0;
  return first ? item.start < offset : item.end <= offset && v.scrollDirection !== 'backward';
}

/** After each render: go to the real end when rows got their first height on the end. */
function keepEnd(instance: ListVirtualizer, totalSize: number): void {
  const record = records.get(instance);
  // Row refs can report a size in the commit, before the list box has grown: wait for that render.
  if (!record?.hold || totalSize !== instance.getTotalSize()) return;
  record.hold = false;
  // A reader who turned back up in between is not on the end any more.
  if (instance.scrollElement && isOnEnd(instance)) goToEnd(instance.scrollElement);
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
  const stopRequests = observeRequests(instance);
  const stopOffset = observeElementOffset(instance, (offset, isScrolling) => {
    followScroll(instance, isScrolling);
    const list = (instance.options as { getListElement?: () => HTMLElement | null }).getListElement?.();
    const scroller = instance.scrollElement;
    if (!list || !scroller) {
      cb(offset, isScrolling);
      return;
    }
    cb(Math.max(0, scroller.getBoundingClientRect().top - list.getBoundingClientRect().top), isScrolling);
  });
  return () => {
    stopRequests();
    stopOffset?.();
  };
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

/** Rows that have only reported 0 px so far. */
const unlaid = new WeakMap<ListVirtualizer, Set<string | number | bigint>>();

// A 0 px measurement keeps the estimate, so an unlaid-out row never collapses the window.
// virtual-core stores that estimate as the measured size (PAN-7805). It is taken out again
// when the row reports a real height, which is then the first one.
function measureRow(el: Element, entry: ResizeObserverEntry | undefined, instance: ListVirtualizer): number {
  const size = defaultMeasureElement(el, entry, instance);
  const index = instance.indexFromElement(el);
  const key = instance.options.getItemKey(index);
  const guessed = unlaid.get(instance) ?? new Set();
  if (size <= 0) {
    if (!instance.itemSizeCache.has(key)) unlaid.set(instance, guessed.add(key));
    return instance.options.estimateSize(index);
  }
  if (guessed.delete(key)) instance.itemSizeCache.delete(key);
  return size;
}

function createVirtualizer(options: VirtualizerOptions<HTMLElement, Element>): ListVirtualizer {
  const instance = new Virtualizer<HTMLElement, Element>(options);
  instance.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjust;
  return instance;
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
  const [instance] = useState(() => createVirtualizer(fullOptions));
  instance.setOptions(fullOptions);
  useLayoutEffect(() => instance._didMount(), [instance]);
  useLayoutEffect(() => {
    attaching.add(instance);
    instance._willUpdate();
    attaching.delete(instance);
  });
  const virtualItems = readItems(instance, fullOptions, tick);
  const totalSize = readTotal(instance, fullOptions, tick);
  useLayoutEffect(() => keepEnd(instance, totalSize));
  return {
    virtualItems,
    totalSize,
    rangeStart: readRangeStart(instance, fullOptions, tick),
    measureElement: instance.measureElement,
    scrollToIndex: (index, opts) => instance.scrollToIndex(index, opts),
  };
}
