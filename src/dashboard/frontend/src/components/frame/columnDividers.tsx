/**
 * columnDividers — the left column's resizable boundaries (PAN-6600): the top
 * divider between the nav block and the lists area (WI-1), and the split
 * divider between the Conversations pane and the lower pane (Issues,
 * Workspaces; WI-2). `ColumnDivider` is the shared drag/keyboard primitive;
 * `useColumnDividers` owns both dividers' state, refs and storage.
 */

import {
  useEffect, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';

export const LEFT_COLUMN_TOP_HEIGHT_KEY = 'overdeck.ui.leftColumnTopHeight';
export const TOP_MIN_HEIGHT = 40;
const TOP_STEP = 16;

/** null means natural height: no key is stored. */
export function clampTopHeight(px: number, natural: number): number | null {
  if (!Number.isFinite(px) || px <= 0) return null;
  if (natural > 0 && px >= natural) return null;
  return Math.max(TOP_MIN_HEIGHT, Math.round(px));
}

function readTopHeight(): number | null {
  try {
    const raw = localStorage.getItem(LEFT_COLUMN_TOP_HEIGHT_KEY);
    if (raw === null) return null;
    return clampTopHeight(Number(raw), 0);
  } catch {
    return null;
  }
}

function persistTopHeight(value: number | null) {
  try {
    if (value === null) localStorage.removeItem(LEFT_COLUMN_TOP_HEIGHT_KEY);
    else localStorage.setItem(LEFT_COLUMN_TOP_HEIGHT_KEY, String(value));
  } catch {
    // storage unavailable
  }
}

export const LEFT_COLUMN_LISTS_SPLIT_KEY = 'overdeck.ui.leftColumnListsSplit';
export const SPLIT_MIN = 15;
export const SPLIT_MAX = 85;
const SPLIT_STEP = 5;

/** null means no saved split: the default cap rule applies. */
export function clampSplit(pct: number): number | null {
  if (!Number.isFinite(pct) || pct <= 0) return null;
  return Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, Math.round(pct)));
}

function readSplit(): number | null {
  try {
    const raw = localStorage.getItem(LEFT_COLUMN_LISTS_SPLIT_KEY);
    if (raw === null) return null;
    return clampSplit(Number(raw));
  } catch {
    return null;
  }
}

function persistSplit(value: number | null) {
  try {
    if (value === null) localStorage.removeItem(LEFT_COLUMN_LISTS_SPLIT_KEY);
    else localStorage.setItem(LEFT_COLUMN_LISTS_SPLIT_KEY, String(value));
  } catch {
    // storage unavailable
  }
}

export interface ColumnDividerHandlers {
  /** pointerdown: returns the rendered value to drag from. */
  onDragStart: () => number;
  /** pointermove while dragging: `deltaY` is the accumulated pointer movement. Preview only, no persist. */
  onDragPreview: (startValue: number, deltaY: number) => void;
  /** pointerup/pointercancel. `moved` is false when the pointer never left its start position. */
  onDragEnd: (moved: boolean) => void;
  /** dblclick: remove the saved key and restore the default. */
  onReset: () => void;
  /** ArrowUp (-1) / ArrowDown (+1): step from the rendered value and persist. */
  onStep: (direction: 1 | -1) => void;
}

export interface ColumnDividerProps extends ColumnDividerHandlers {
  label: string;
  testId: string;
  /** A visible hairline at rest, not only on hover/focus/drag. */
  line?: boolean;
  valueNow?: number;
  valueMin?: number;
  valueMax?: number;
}

function classes(...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(' ');
}

/** A zero-height flex child with an 8 px hit area centred on the boundary it sits on. */
export function ColumnDivider({
  label, testId, line = false, valueNow, valueMin, valueMax,
  onDragStart, onDragPreview, onDragEnd, onReset, onStep,
}: ColumnDividerProps) {
  const dragRef = useRef<{ startY: number; startValue: number } | null>(null);
  const movedRef = useRef(false);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    movedRef.current = false;
    dragRef.current = { startY: event.clientY, startValue: onDragStart() };
  };
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const deltaY = event.clientY - drag.startY;
    if (deltaY !== 0) movedRef.current = true;
    onDragPreview(drag.startValue, deltaY);
  };
  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    dragRef.current = null;
    onDragEnd(movedRef.current);
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      onStep(-1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      onStep(1);
    }
  };

  return (
    <div className="relative z-10 h-0 shrink-0">
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={label}
        aria-valuenow={valueNow}
        aria-valuemin={valueMin}
        aria-valuemax={valueMax}
        tabIndex={0}
        data-testid={testId}
        className="group absolute inset-x-0 -top-1 flex h-2 cursor-row-resize touch-none select-none items-center justify-center outline-none"
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={onReset}
        onKeyDown={handleKeyDown}
      >
        <span
          aria-hidden
          className={classes(
            'pointer-events-none absolute inset-x-0 h-px',
            line ? 'bg-border' : 'bg-transparent group-hover:bg-border group-focus-visible:bg-border',
          )}
        />
        <span
          aria-hidden
          className="pointer-events-none h-0.5 w-8 rounded-full bg-transparent transition-colors group-hover:bg-muted-foreground group-focus-visible:bg-muted-foreground"
        />
      </div>
    </div>
  );
}

interface TopMetrics {
  rendered: number;
  natural: number;
}

interface SplitMetrics {
  convHeight: number;
  listsHeight: number;
}

export interface UseColumnDividersResult {
  topRef: RefObject<HTMLDivElement | null>;
  topContentRef: RefObject<HTMLDivElement | null>;
  topHeight: number | null;
  topDivider: ColumnDividerHandlers;
  topValueNow: number | undefined;
  topValueMin: number;
  topValueMax: number | undefined;
  listsRef: RefObject<HTMLDivElement | null>;
  convRef: RefObject<HTMLDivElement | null>;
  lowerContentRef: RefObject<HTMLDivElement | null>;
  split: number | null;
  splitDivider: ColumnDividerHandlers;
  splitValueNow: number | undefined;
  splitValueMin: number;
  splitValueMax: number;
  /** The lower pane's natural (unclamped) height, for the default split cap. null until measured. */
  lowerNatural: number | null;
}

export function useColumnDividers(): UseColumnDividersResult {
  const topRef = useRef<HTMLDivElement | null>(null);
  const topContentRef = useRef<HTMLDivElement | null>(null);
  const [topHeight, setTopHeight] = useState<number | null>(readTopHeight);
  const topHeightRef = useRef(topHeight);
  useEffect(() => {
    topHeightRef.current = topHeight;
  }, [topHeight]);
  const [topMetrics, setTopMetrics] = useState<TopMetrics | null>(null);

  useEffect(() => {
    const top = topRef.current;
    const content = topContentRef.current;
    if (!top || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setTopMetrics({
        rendered: Math.ceil(top.getBoundingClientRect().height),
        natural: Math.ceil(content.getBoundingClientRect().height),
      });
    });
    observer.observe(top);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const naturalTopHeight = () => topContentRef.current?.getBoundingClientRect().height ?? 0;
  const renderedTopHeight = () => topRef.current?.getBoundingClientRect().height ?? 0;

  const topDivider: ColumnDividerHandlers = {
    onDragStart: renderedTopHeight,
    onDragPreview: (startValue, deltaY) => {
      setTopHeight(clampTopHeight(startValue + deltaY, naturalTopHeight()));
    },
    onDragEnd: (moved) => {
      if (!moved) return;
      persistTopHeight(topHeightRef.current);
    },
    onReset: () => {
      setTopHeight(null);
      persistTopHeight(null);
    },
    onStep: (direction) => {
      const next = clampTopHeight(renderedTopHeight() + direction * TOP_STEP, naturalTopHeight());
      setTopHeight(next);
      persistTopHeight(next);
    },
  };

  const listsRef = useRef<HTMLDivElement | null>(null);
  const convRef = useRef<HTMLDivElement | null>(null);
  const lowerContentRef = useRef<HTMLDivElement | null>(null);
  const [split, setSplit] = useState<number | null>(readSplit);
  const splitRef = useRef(split);
  useEffect(() => {
    splitRef.current = split;
  }, [split]);
  const [splitMetrics, setSplitMetrics] = useState<SplitMetrics | null>(null);
  const [lowerNatural, setLowerNatural] = useState<number | null>(null);

  useEffect(() => {
    const lists = listsRef.current;
    const conv = convRef.current;
    if (!lists || !conv || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setSplitMetrics({
        convHeight: conv.getBoundingClientRect().height,
        listsHeight: lists.getBoundingClientRect().height,
      });
    });
    observer.observe(lists);
    observer.observe(conv);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const content = lowerContentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setLowerNatural(Math.ceil(content.getBoundingClientRect().height));
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const renderedSplitPercent = () => {
    const total = listsRef.current?.getBoundingClientRect().height ?? 0;
    const conv = convRef.current?.getBoundingClientRect().height ?? 0;
    return total > 0 ? (conv / total) * 100 : 0;
  };

  const splitDivider: ColumnDividerHandlers = {
    onDragStart: renderedSplitPercent,
    onDragPreview: (startValue, deltaY) => {
      const total = listsRef.current?.getBoundingClientRect().height ?? 0;
      const deltaPercent = total > 0 ? (deltaY / total) * 100 : 0;
      setSplit(clampSplit(startValue + deltaPercent));
    },
    onDragEnd: (moved) => {
      if (!moved) return;
      persistSplit(splitRef.current);
    },
    onReset: () => {
      setSplit(null);
      persistSplit(null);
    },
    onStep: (direction) => {
      const next = clampSplit(renderedSplitPercent() + direction * SPLIT_STEP);
      setSplit(next);
      persistSplit(next);
    },
  };

  return {
    topRef,
    topContentRef,
    topHeight,
    topDivider,
    topValueNow: topMetrics?.rendered,
    topValueMin: TOP_MIN_HEIGHT,
    topValueMax: topMetrics?.natural,
    listsRef,
    convRef,
    lowerContentRef,
    split,
    splitDivider,
    splitValueNow: splitMetrics && splitMetrics.listsHeight > 0
      ? Math.round((splitMetrics.convHeight / splitMetrics.listsHeight) * 100)
      : undefined,
    splitValueMin: SPLIT_MIN,
    splitValueMax: SPLIT_MAX,
    lowerNatural,
  };
}
