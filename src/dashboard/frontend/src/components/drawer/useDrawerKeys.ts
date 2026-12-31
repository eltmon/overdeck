/**
 * PAN-8037 (FR-3, D-8) — the keys of the issue drawer: the same as on Home, for the cards and the
 * Start button at the top of the issue. A key acts on the question with the focus, else on the first
 * one without an answer. The arrows keep scrolling, and Enter only sends: the drawer has no rows.
 *
 * After a click on a title the focus is still on that link, under the drawer. So a key first takes the
 * focus to its question, and Enter leaves only a button or a link of the drawer to itself.
 */
import { useEffect, type RefObject } from 'react';
import { isNotEditingFocus, registerShortcut } from '../../lib/shortcuts/registry';
import { answerShortcutDefs, type AnswerKeyHandlers } from '../answerKeys/answerShortcuts';
import { blockAround, focusForKeys, keyTarget, type KeyTarget } from '../answerKeys/keyTargets';

const TOP = '[data-testid="issue-top-band"]';
const ABOVE = '[role="dialog"], [role="alertdialog"]';
const MENU = '[role="menu"], [role="listbox"], [aria-haspopup][aria-expanded="true"]';

function drawerKeyHandlers(drawer: HTMLElement | null): AnswerKeyHandlers {
  const top = drawer?.querySelector(TOP) ?? null;
  const target = (name: KeyTarget, index?: number): HTMLElement | null => (top ? keyTarget(top, name, index) : null);
  const option = (index: number): HTMLElement | null => target('pick', index) ?? target('choice', index);
  const press = (control: HTMLElement | null): void => {
    if (!control) return;
    const block = blockAround(control);
    // The question keeps the focus, because the press can disable or remove its button.
    if (!block) control.focus();
    else if (document.activeElement !== block) focusForKeys(block);
    control.click();
  };
  return {
    disabled: drawer === null
      || Array.from(document.querySelectorAll(ABOVE)).some((dialog) => dialog !== drawer)
      || document.activeElement?.closest(MENU) != null,
    open: () => press(target('send')),
    canStart: () => target('start') !== null,
    start: () => press(target('start')),
    canApprove: () => target('approve') !== null,
    approve: () => press(target('approve')),
    canReply: () => target('reply') !== null,
    reply: () => target('reply')?.focus(),
    canPick: (index) => option(index) !== null,
    pick: (index) => {
      const control = option(index);
      // D-7: a choice sends at a press, so the digit only goes there; Enter presses it.
      if (control?.dataset.key === 'choice') control.focus();
      else press(control);
    },
    keepsEnter: ({ target: from }) => {
      const activatable = from instanceof Element ? from.closest('button, a, [role="button"]') : null;
      return activatable !== null && drawer?.contains(activatable) === true;
    },
  };
}

/** Registers the keys while an issue is open. `drawer` is the panel, not the scrim around it. */
export function useDrawerKeys(drawer: RefObject<HTMLElement | null>, issueId: string | null): void {
  const open = issueId !== null;
  useEffect(() => {
    if (!open) return undefined;
    // Home's message box can have the focus when an address opens the drawer over it: a key must not be typed there.
    const active = document.activeElement;
    if (active instanceof HTMLElement && !isNotEditingFocus(active) && !drawer.current?.contains(active)) active.blur();
    const off = answerShortcutDefs('drawer', () => drawerKeyHandlers(drawer.current)).map(registerShortcut);
    return () => off.forEach((unregister) => unregister());
  }, [open, drawer]);
}
