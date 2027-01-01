import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import { RESIZE_HANDLE_FOCUS, resizeHandleProps } from '../shared/resizeHandle';
import { SessionFeedSidebar } from '../sessionFeed/SessionFeedSidebar';
import { PAGE_MIN_WIDTH, fitSidePanel, savedLeftColumnWidth, useHostWidth } from './sidePanelFit';
import { useOverlayPanel } from './useOverlayPanel';

export const SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY = 'overdeck.ui.sessionFeedSidebarOpen';
export const SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY = 'overdeck.ui.sessionFeedSidebarWidth';
const DEFAULT_WIDTH = 320;
const MIN_WIDTH = 240;
const MAX_WIDTH = 640;
const DRAWER_QUERY = '(max-width: 899px)';

/**
 * A saved 'true'/'false' wins; otherwise the feed starts closed where it would cover the page: in drawer
 * mode (PAN-6648), or where the page beside it would get less than its 480 px (PAN-6977).
 */
export function readSessionFeedSidebarOpen(): boolean {
  let stored: string | null = null;
  try { stored = localStorage.getItem(SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY); }
  catch { /* storage unavailable: fall through to the width default */ }
  if (stored === 'true') return true;
  if (stored === 'false') return false;
  return !isDrawer() && window.innerWidth - savedLeftColumnWidth() >= PAGE_MIN_WIDTH + MIN_WIDTH;
}

const clampWidth = (width: number) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width));

function readWidth(): number {
  try {
    const stored = localStorage.getItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY);
    if (!stored?.trim()) return DEFAULT_WIDTH;
    const width = Number(stored);
    return Number.isFinite(width) ? clampWidth(width) : DEFAULT_WIDTH;
  } catch { return DEFAULT_WIDTH; }
}

function saveWidth(width: number): void {
  try { localStorage.setItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY, String(width)); }
  catch { /* storage unavailable */ }
}

function subscribeDrawer(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia(DRAWER_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function isDrawer(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(DRAWER_QUERY).matches;
}

export function RightColumn({ selectedProjectKey, onClose }: { selectedProjectKey: string | null; onClose: () => void }) {
  const windowDrawer = useSyncExternalStore(subscribeDrawer, isDrawer, () => false);
  const [width, setWidth] = useState(readWidth);
  // PAN-6977: the feed shrinks to leave the page 480 px, and is a drawer when its own minimum no longer fits.
  const { hostRef, hostWidth, panelRef } = useHostWidth();
  const fit = fitSidePanel({ host: hostWidth, saved: width, min: MIN_WIDTH, neighbourMin: PAGE_MIN_WIDTH });
  const drawer = windowDrawer || fit.overlay;
  useOverlayPanel({ panelRef, active: drawer, level: 1, onClose });
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupDragRef.current?.(), []);
  useEffect(() => {
    if (drawer) cleanupDragRef.current?.();
  }, [drawer]);

  const resizeTo = (next: number) => {
    setWidth(next);
    saveWidth(next);
  };
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drawer) return;
    event.preventDefault();
    cleanupDragRef.current?.();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = fit.width;
    let latest = width;
    handle.setPointerCapture?.(pointerId);
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      const next = clampWidth(startWidth + startX - move.clientX);
      latest = next;
      setWidth(next);
    };
    const finish = (final: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      cleanupDragRef.current = null;
      if (final) saveWidth(latest);
    };
    const onUp = (up: PointerEvent) => { if (up.pointerId === pointerId) finish(true); };
    const onCancel = (cancel: PointerEvent) => { if (cancel.pointerId === pointerId) finish(false); };
    cleanupDragRef.current = () => finish(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  return (
    <>
      {drawer && <div data-testid="right-column-overlay" className="fixed inset-0 z-40 bg-black/40" onClick={onClose} />}
      <aside
        id="activity-feed-panel"
        ref={hostRef}
        data-testid="right-column"
        tabIndex={drawer ? -1 : undefined}
        className={`flex h-full min-h-0 shrink-0 flex-col border-l border-border bg-background outline-none ${drawer ? 'fixed inset-y-0 right-0 z-50 shadow-overlay' : 'relative'}`}
        style={{ width: drawer ? width : fit.width, maxWidth: drawer ? '100vw' : undefined }}
      >
        {!drawer && (
          <div
            {...resizeHandleProps({
              label: 'Resize activity feed', orientation: 'vertical', grow: 'ArrowLeft', step: 16,
              value: fit.width, min: MIN_WIDTH, max: MAX_WIDTH, onResize: resizeTo,
            })}
            data-testid="right-column-resize"
            className={`absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize ${RESIZE_HANDLE_FOCUS}`}
            onPointerDown={startResize}
          />
        )}
        <SessionFeedSidebar selectedProjectKey={selectedProjectKey} onClose={onClose} />
      </aside>
    </>
  );
}
