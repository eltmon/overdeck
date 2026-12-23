/**
 * PAN-6977 — how a side panel shares its host with the page beside it. The panel
 * shrinks to leave the neighbour its minimum width; when its own minimum no longer
 * fits it becomes an overlay. The rule reads the host's width, which a mode switch
 * does not change, so it cannot flicker.
 *
 * It also holds the left column's saved width and collapsed state, so the other
 * side panels can work out the page's room before React renders the column.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';

/** The routed page beside the Activity feed is never narrower than this. */
export const PAGE_MIN_WIDTH = 480;
/** The Stage pane beside an inline work dock is never narrower than this. */
export const PANE_MIN_WIDTH = 400;

export const LEFT_COLUMN_WIDTH_KEY = 'overdeck.ui.leftColumnWidth';
export const LEFT_COLUMN_COLLAPSED_KEY = 'overdeck.ui.leftColumnCollapsed';
export const LEFT_COLUMN_DEFAULT_WIDTH = 264;
export const LEFT_COLUMN_MIN_WIDTH = 240;
export const LEFT_COLUMN_MAX_WIDTH = 640;
export const LEFT_COLUMN_COLLAPSED_WIDTH = 48;

export interface SidePanelFit { overlay: boolean; width: number }

export function fitSidePanel({ host, saved, min, neighbourMin }: {
  host: number; saved: number; min: number; neighbourMin: number;
}): SidePanelFit {
  if (host <= 0) return { overlay: false, width: saved }; // not measured yet
  const room = host - neighbourMin;
  if (room >= min) return { overlay: false, width: Math.min(saved, room) };
  return { overlay: true, width: Math.min(saved, host) };
}

/** The width of the parent of the element that gets `hostRef`; 0 until it is measured. */
export function useHostWidth(): { hostRef: (el: HTMLElement | null) => void; hostWidth: number; panelRef: RefObject<HTMLElement | null> } {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [hostWidth, setHostWidth] = useState(0);
  const panelRef = useRef<HTMLElement | null>(null);
  // Measured in the ref callback, before paint, so the first frame already has the right mode.
  const hostRef = (el: HTMLElement | null) => {
    panelRef.current = el;
    const parent = el?.parentElement;
    if (!parent) return;
    setHost(parent);
    const width = Math.floor(parent.getBoundingClientRect().width);
    if (width > 0) setHostWidth(width);
  };
  useEffect(() => {
    if (!host || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const width = Math.floor(entries[entries.length - 1]?.contentRect.width ?? 0);
      if (width > 0) setHostWidth(width);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [host]);
  return { hostRef, hostWidth, panelRef };
}

export const clampLeftColumnWidth = (width: number) =>
  Math.max(LEFT_COLUMN_MIN_WIDTH, Math.min(LEFT_COLUMN_MAX_WIDTH, width));

export function readLeftColumnWidth(): number {
  try {
    const saved = Number(localStorage.getItem(LEFT_COLUMN_WIDTH_KEY));
    return saved ? clampLeftColumnWidth(saved) : LEFT_COLUMN_DEFAULT_WIDTH;
  } catch {
    return LEFT_COLUMN_DEFAULT_WIDTH;
  }
}

export function readLeftColumnCollapsed(): boolean {
  try { return localStorage.getItem(LEFT_COLUMN_COLLAPSED_KEY) === 'true'; } catch { return false; }
}

/** The left column's width in a window 900 px or wider, before React renders it. */
export function savedLeftColumnWidth(): number {
  if (readLeftColumnCollapsed()) return LEFT_COLUMN_COLLAPSED_WIDTH;
  return Math.min(readLeftColumnWidth(), window.innerWidth - PAGE_MIN_WIDTH);
}
