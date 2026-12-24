/**
 * What is on screen, told to the message bars without a render of the timeline
 * (PAN-7204). The timeline says how to measure; the store measures at most once
 * for each animation frame and tells its subscribers only about a change.
 */
import { compareTimelineKeys, timelineKeyOfMessage, type TimelineKey } from '@overdeck/contracts';
import type { MessagesTimelineRow } from '../MessagesTimeline.logic';
import type { VisibleRange } from './marks';

export interface VisibleRangeStore {
  subscribe: (listener: () => void) => () => void;
  get: () => VisibleRange | null;
  set: (range: VisibleRange | null) => void;
  /** Measure in the next frame, and with this function from now on. */
  measureWith: (measure: () => VisibleRange | null) => void;
  /** Measure again in the next frame, after a scroll or a resize. */
  refresh: () => void;
  stop: () => void;
}

const isSame = (a: VisibleRange | null, b: VisibleRange | null): boolean =>
  a === b || (a !== null && b !== null && compareTimelineKeys(a.first, b.first) === 0 && compareTimelineKeys(a.last, b.last) === 0);

export function createVisibleRange(): VisibleRangeStore {
  let current: VisibleRange | null = null;
  let measure: (() => VisibleRange | null) | null = null;
  let frame: number | null = null;
  const listeners = new Set<() => void>();
  const set = (range: VisibleRange | null) => {
    if (isSame(current, range)) return;
    current = range;
    for (const listener of listeners) listener();
  };
  const refresh = () => {
    if (!measure || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (measure) set(measure());
    });
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: () => current,
    set,
    measureWith: (next) => {
      measure = next;
      refresh();
    },
    refresh,
    stop: () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      measure = null;
    },
  };
}

const keyOfRow = (row: MessagesTimelineRow): TimelineKey =>
  row.kind === 'message' ? timelineKeyOfMessage(row.message) : [row.createdAt ?? '', 0, 1, row.id];

/** The key of a row, or of the row before it when it has no time (the working indicator). */
function keyAtOrBefore(rows: readonly MessagesTimelineRow[], index: number): TimelineKey | null {
  for (let i = Math.min(index, rows.length - 1); i >= 0; i--) if (rows[i]!.createdAt) return keyOfRow(rows[i]!);
  return null;
}

/**
 * The first and last row on screen. The virtualizer knows the virtual rows; the
 * tail rows after them (from `tailStart`) are in normal flow and are measured.
 */
export function measureVisibleRange(
  container: HTMLElement | null,
  rows: readonly MessagesTimelineRow[],
  tailStart: number,
  virtualRange: { startIndex: number; endIndex: number } | null,
): VisibleRange | null {
  if (!container) return null;
  const screen = container.getBoundingClientRect();
  const tail = [...container.querySelectorAll<HTMLElement>('[data-search-row-id]:not([data-index])')].map((row) => row.getBoundingClientRect());
  const isOnScreen = (row: DOMRect) => row.bottom > screen.top && row.top < screen.bottom;
  const virtual = tailStart > 0 && virtualRange && (!tail[0] || tail[0].top > screen.top) ? virtualRange : null;
  const onScreen = tail.flatMap((row, i) => (isOnScreen(row) ? [tailStart + i] : []));
  const firstIndex = virtual?.startIndex ?? onScreen[0] ?? -1;
  const lastIndex = onScreen[onScreen.length - 1] ?? virtual?.endIndex ?? -1;
  const first = keyAtOrBefore(rows, firstIndex);
  const last = keyAtOrBefore(rows, lastIndex);
  return first && last ? { first, last } : null;
}
