// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
//
// PAN-6040 (browser P4, WI-5): the overlay's host element. A `popover=manual`
// div covering the viewport holds a closed shadow root with a constructed
// sheet (FR-13); a second constructed sheet on the document sets the
// crosshair. Page popovers and modal dialogs sit in the top layer, so the host
// re-shows itself last, inside the topmost modal (upstream `raiseOverlay`).
// Adaptations: the host keeps `pointer-events: none` like upstream's, and the
// overlay has no interactive nodes (the dashboard draws the palette and
// editor), so upstream's focus and PAGE_ISOLATED_EVENTS handling on the host
// is not needed; `showPopover` is feature-detected.
import type { BrowserDesignTheme, BrowserDesignTool } from '@overdeck/contracts';

import { CURSOR_CSS, OVERLAY_ATTRIBUTE, OVERLAY_CSS, TOOL_ATTRIBUTE, Z_INDEX_OVERLAY } from './styles';

export interface OverlayHost {
  /** The container every outline, label and region box is appended to. */
  readonly root: HTMLElement;
  setTheme(theme: BrowserDesignTheme): void;
  setTool(tool: BrowserDesignTool): void;
  /** Hides the hover outline (`note` crops) or the whole overlay (`clean` captures). */
  setCaptureMode(mode: 'note' | 'clean' | null): void;
  /** Removes every node, sheet, attribute, listener and observer the host added. */
  destroy(): void;
}

type PopoverElement = HTMLElement & { showPopover?: () => void; hidePopover?: () => void };

export function createOverlayHost(doc: Document, theme: BrowserDesignTheme): OverlayHost {
  const win = doc.defaultView as Window;
  const host = doc.createElement('div') as PopoverElement;
  host.setAttribute(OVERLAY_ATTRIBUTE, '');
  host.setAttribute('dir', 'ltr');
  host.setAttribute('popover', 'manual');
  // Resets the UA popover box (fit-content size, auto margin, border, padding, Canvas background).
  host.style.cssText = `position:fixed;inset:0;width:auto;height:auto;margin:0;border:0;padding:0;overflow:visible;background:transparent;color:inherit;z-index:${Z_INDEX_OVERLAY};pointer-events:none`;
  const shadowRoot = host.attachShadow({ mode: 'closed' });
  // Constructed sheets are exempt from the page's CSP style-src; <style> elements are not.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(OVERLAY_CSS);
  shadowRoot.adoptedStyleSheets = [sheet];
  const cursorSheet = new CSSStyleSheet();
  cursorSheet.replaceSync(CURSOR_CSS);
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, cursorSheet];

  const root = doc.createElement('div');
  root.className = 'root';
  root.setAttribute(OVERLAY_ATTRIBUTE, '');
  shadowRoot.appendChild(root);

  const setTheme = (next: BrowserDesignTheme): void => {
    host.style.setProperty('--od-ring', next.ring);
    host.style.setProperty('--od-ring-foreground', next.ringForeground);
    host.style.setProperty('--od-label-font', next.labelFont);
  };
  setTheme(theme);

  // Page popovers and modal dialogs sit in the top layer above any z-index, and a modal makes
  // everything outside it inert, so the overlay is shown last and lives inside the topmost modal.
  // Modals in the order they opened, since DOM order does not say which one blocks the rest.
  const openedModals: Element[] = [];
  const canPopover = typeof host.showPopover === 'function';
  const isOpen = (): boolean => !canPopover || host.matches(':popover-open');
  const lastModal = (candidates: ArrayLike<Element>): Element | null => {
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const dialog = candidates[index]!;
      if (dialog.matches(':modal')) return dialog;
    }
    return null;
  };
  const raiseOverlay = (): void => {
    const parent =
      doc.activeElement?.closest('dialog:modal') ??
      lastModal(openedModals) ??
      lastModal(doc.querySelectorAll('dialog')) ??
      doc.documentElement;
    if (host.parentElement !== parent) parent.appendChild(host);
    if (!canPopover) return;
    if (host.matches(':popover-open')) host.hidePopover?.();
    host.showPopover?.();
  };
  const onPageToggle = (event: Event): void => {
    const target = event.target;
    if (target === host) return;
    if (target instanceof HTMLDialogElement) {
      const index = openedModals.indexOf(target);
      if (index !== -1) openedModals.splice(index, 1);
      if (target.matches(':modal')) openedModals.push(target);
    }
    raiseOverlay();
  };
  // Removing an open dialog hides the overlay inside it without a toggle event.
  const detachObserver = new MutationObserver(() => {
    if (!host.isConnected || !isOpen()) raiseOverlay();
  });

  raiseOverlay();
  win.addEventListener('toggle', onPageToggle, true);
  detachObserver.observe(doc.documentElement, { childList: true, subtree: true });

  return {
    root,
    setTheme,
    setTool(tool) {
      doc.documentElement.setAttribute(TOOL_ATTRIBUTE, tool);
    },
    setCaptureMode(mode) {
      root.classList.toggle('hidden-hover', mode === 'note');
      host.style.visibility = mode === 'clean' ? 'hidden' : '';
    },
    destroy() {
      detachObserver.disconnect();
      win.removeEventListener('toggle', onPageToggle, true);
      doc.documentElement.removeAttribute(TOOL_ATTRIBUTE);
      doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((candidate) => candidate !== cursorSheet);
      host.remove();
    },
  };
}
