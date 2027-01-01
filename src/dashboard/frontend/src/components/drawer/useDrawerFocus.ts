/**
 * PAN-8431 (D-5, D-6) — the focus of the issue window. The window itself takes it, not its first
 * button: Enter still sends an answer, the arrows scroll a narrow window, and the answer keys act at once.
 *
 * Focus that lands on the page behind goes back into the window. Focus on `<body>` does not: after
 * Shift+Escape in a terminal of the window, Tab goes on from there.
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { wrapTab } from '../../lib/focusables';

const ABOVE = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** The element with the focus; null while only the page has it. */
function focusedElement(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body && active.isConnected ? active : null;
}

/**
 * The window can have the focus only until it loses it or the mouse is pressed in it. Else a click on its text would
 * focus the window, and the arrows would no longer scroll the box that was clicked.
 */
function focusPanel(panel: HTMLElement | null): void {
  if (!panel) return;
  const release = (): void => {
    panel.removeAttribute('tabindex');
    panel.removeEventListener('blur', release);
    panel.removeEventListener('mousedown', release);
  };
  panel.setAttribute('tabindex', '-1');
  panel.addEventListener('blur', release);
  panel.addEventListener('mousedown', release);
  panel.focus({ preventScroll: true });
}

/** Call it before `useDrawerKeys`, which takes the focus out of a text field. The result is the `onKeyDown` of `panel`. */
export function useDrawerFocus(panel: RefObject<HTMLElement | null>, issueId: string | null): (event: ReactKeyboardEvent) => void {
  const open = issueId !== null;
  const [before] = useState(focusedElement);
  const opener = useRef(before);

  useEffect(() => {
    if (!open) return undefined;
    const focused = focusedElement();
    if (!focused || !panel.current?.contains(focused)) {
      // The search window gives its focus back between the first render and now.
      if (focused) opener.current = focused;
      focusPanel(panel.current);
    }
    const onFocusIn = ({ target }: FocusEvent): void => {
      const scrim = panel.current?.parentElement;
      if (!(target instanceof HTMLElement) || !scrim || scrim.contains(target)) return;
      // Messages and menus are not in the parent of the scrim: they stand above the window.
      if (!scrim.parentElement?.contains(target) || target === document.body || target.closest(ABOVE)) return;
      if (!opener.current?.isConnected) opener.current = target;
      focusPanel(panel.current);
    };
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      // With the opener gone, `useHomeKeys` chooses the next row.
      if (focusedElement() === null && opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    };
  }, [open, panel]);

  // Another issue replaces this one, and the control with the focus went with it.
  useEffect(() => {
    if (issueId !== null && focusedElement() === null) focusPanel(panel.current);
  }, [issueId, panel]);

  return (event) => {
    if (event.defaultPrevented || !(event.target instanceof Node) || !panel.current?.contains(event.target)) return;
    wrapTab(event, panel.current);
  };
}
