import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import { SessionFeedSidebar } from '../sessionFeed/SessionFeedSidebar';
import { isRealProjectKey } from '../CommandDeck/projectsData';
import { useProjectScope } from './deck/useProjectScope';

export const SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY = 'overdeck.ui.sessionFeedSidebarOpen';
export const SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY = 'overdeck.ui.sessionFeedSidebarWidth';
const DEFAULT_WIDTH = 320;
const MIN_WIDTH = 240;
const MAX_WIDTH = 640;
const DRAWER_QUERY = '(max-width: 899px)';

/** A saved 'true'/'false' wins; otherwise the feed starts closed in drawer mode, where it would cover the page (PAN-6648). */
export function readSessionFeedSidebarOpen(): boolean {
  let stored: string | null = null;
  try { stored = localStorage.getItem(SESSION_FEED_SIDEBAR_OPEN_STORAGE_KEY); }
  catch { /* storage unavailable: fall through to the width default */ }
  if (stored === 'true') return true;
  if (stored === 'false') return false;
  return !isDrawer();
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
  const scoped = isRealProjectKey(selectedProjectKey);
  const { projectIssueIds, projectConvIdSet } = useProjectScope(scoped ? selectedProjectKey : null);
  const drawer = useSyncExternalStore(subscribeDrawer, isDrawer, () => false);
  const [width, setWidth] = useState(readWidth);
  const widthRef = useRef(width);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupDragRef.current?.(), []);
  useEffect(() => {
    if (drawer) cleanupDragRef.current?.();
  }, [drawer]);

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drawer) return;
    event.preventDefault();
    cleanupDragRef.current?.();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = widthRef.current;
    handle.setPointerCapture?.(pointerId);
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      const next = clampWidth(startWidth + startX - move.clientX);
      widthRef.current = next;
      setWidth(next);
    };
    const finish = (final: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      cleanupDragRef.current = null;
      if (final) {
        try { localStorage.setItem(SESSION_FEED_SIDEBAR_WIDTH_STORAGE_KEY, String(widthRef.current)); }
        catch { /* storage unavailable */ }
      }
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
        data-testid="right-column"
        className={`flex h-full min-h-0 shrink-0 flex-col border-l border-border bg-background ${drawer ? 'fixed inset-y-0 right-0 z-50 shadow-overlay' : 'relative'}`}
        style={{ width, maxWidth: drawer ? '100vw' : undefined }}
      >
        {!drawer && <div role="separator" aria-orientation="vertical" aria-label="Resize activity feed" data-testid="right-column-resize" className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize" onPointerDown={startResize} />}
        <SessionFeedSidebar
          embedded
          scopeSwitcher
          onClose={onClose}
          projectScopeAvailable={scoped}
          projectIssueIds={scoped ? projectIssueIds : undefined}
          projectConversationIds={scoped ? projectConvIdSet : undefined}
        />
      </aside>
    </>
  );
}
