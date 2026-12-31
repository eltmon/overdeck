/**
 * PAN-7073 — focus and Escape for a panel that covers the page.
 *
 * No focus trap and no `role="dialog"`/`aria-modal`: these panels are navigation and
 * tool regions, not dialogs (D-2). "Active" means the panel starts to cover the page,
 * for any reason — a click, a shortcut, a page load, or an inline panel that no longer
 * fits; a panel that turns inline is still on screen, so the focus stays where it is
 * (D-4). An open menu or dialog is detected in the DOM in the capture phase, before any
 * handler can remove it, because several popovers close on Escape without
 * `preventDefault()` (D-5) — this only sees a dialog that carries
 * `role="dialog"`/`"alertdialog"` or `role="menu"`, so a full-screen overlay with its own
 * Escape handler (`CommandPaletteHost.tsx`, `PlanDialog.tsx`) needs one of those roles, or it and
 * the panel behind it both close on one Escape. Panels stack by level — the dock is level
 * 0, the feed and the left column are level 1 — and only the top one takes Escape (D-6).
 */
import { useEffect, useEffectEvent, useState, type RefObject } from 'react';

const LAYER = '[role="dialog"], [role="alertdialog"], [role="menu"]';
interface OpenPanel { level: number; el: HTMLElement }
/** Panels that cover something now, lowest first; the last one is on top. */
const openPanels: OpenPanel[] = [];

/** happy-dom has no checkVisibility; count the element as visible there. */
const isVisible = (el: Element): boolean => el.checkVisibility?.() ?? true;

const layerIsOpen = (): boolean => [...document.querySelectorAll(LAYER)].some(isVisible);

export function useOverlayPanel({ panelRef, active, level, onClose }: {
  panelRef: RefObject<HTMLElement | null>; active: boolean; level: number; onClose: () => void;
}): void {
  const [wasActive, setWasActive] = useState(false);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  if (active !== wasActive) {
    setWasActive(active);
    if (active) {
      const focused = document.activeElement;
      setOpener(focused instanceof HTMLElement && focused !== document.body ? focused : null);
    }
  }
  const close = useEffectEvent(onClose);
  useEffect(() => {
    const panel = panelRef.current;
    if (!active || !panel) return;
    const entry: OpenPanel = { level, el: panel };
    const above = openPanels.findIndex((other) => other.level > level);
    openPanels.splice(above === -1 ? openPanels.length : above, 0, entry);
    const isTop = () => openPanels.at(-1) === entry;
    const focused = document.activeElement;
    if (isTop() && !panel.contains(focused) && !focused?.closest(LAYER)) panel.focus({ preventScroll: true });
    let layerWasOpen = false;
    const onCapture = (event: KeyboardEvent) => {
      if (event.key === 'Escape') layerWasOpen = layerIsOpen();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (layerWasOpen || !isTop()) return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', onCapture, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onCapture, true);
      window.removeEventListener('keydown', onKeyDown);
      openPanels.splice(openPanels.indexOf(entry), 1);
      // Still on screen (the panel became inline), or focus already went elsewhere: leave it.
      if (panel.isConnected && isVisible(panel)) return;
      const now = document.activeElement;
      const lost = now === null || now === document.body || panel.contains(now);
      if (!lost) return;
      // A panel that still covers the opener gets the focus instead.
      const top = openPanels.at(-1)?.el;
      const target = top && !top.contains(opener) ? top : opener;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [active, level, opener, panelRef]);
}
