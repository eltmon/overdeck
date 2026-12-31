/**
 * PAN-8037 (FR-1, FR-2) — Home with the keyboard. The selected row has the DOM focus and
 * `data-selected`; both are set here, on the element itself, so React does not undo them.
 *
 * Only a key selects a row: ↓ or ↑ while nothing has the focus, ↓ in the empty message box, or a Tab
 * into a row. A click ends the selection, because "s" after a click belongs to the message box.
 * A key presses the real button of the row (`keyTarget`).
 *
 * When the selected row goes or is answered, the next one of its section is selected. That is found
 * from the key of the row, never from "the focus is lost": the browser moves the focus to the page at
 * once or some frames later, and a letter typed then would land in the message box. A
 * `MutationObserver` runs before the next key.
 *
 * While Home holds its rows (`useHomePlaces`, PAN-8285), another row of the same issue can take the place of the
 * selected one. The selection stays there, so that no "s" starts another issue; it goes on only after an answer or a start.
 */
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { isNotEditingFocus, registerShortcut } from '../../lib/shortcuts/registry';
import { useDashboardStore } from '../../lib/store';
import { answerShortcutDefs, type AnswerKeyHandlers } from '../answerKeys/answerShortcuts';
import { blockAround, focusForKeys, isAnswered, keyTarget, type KeyTarget } from '../answerKeys/keyTargets';

const DIALOG = '[role="dialog"], [role="alertdialog"]';
const ROW = '[data-key-row]';

const keyOf = (row: HTMLElement): string => row.dataset.keyRow ?? '';
/** The box around a row that keeps its place. */
const placeOf = (row: Element): Element | null => row.closest('[data-place]');
const sectionOf = (row: Element): string => row.closest('section')?.id ?? '';
const nothingHasFocus = (): boolean => document.activeElement === null || document.activeElement === document.body;

interface HomeKeys {
  handlers(): AnswerKeyHandlers;
  onKeyDown(event: KeyboardEvent): void;
  /** Selects the next row when the selected one has gone or is answered, and gives a lost focus back. */
  settle(): void;
  dispose(): void;
}

function createHomeKeys(container: HTMLElement): HomeKeys {
  /** The selected row; `answered` from before the last change, so that only a new answer moves on. */
  let selected: { key: string; element: HTMLElement; place: Element | null; answered: boolean; started: boolean } | null = null;
  /** The rows as they were before the last change. */
  let order: { key: string; section: string }[] = [];
  let tabbing = false;
  /** The person writes in a text field of the row, and has not sent it. */
  let writing = false;

  const rows = (): HTMLElement[] => Array.from(container.querySelectorAll<HTMLElement>(ROW));
  const rowWithKey = (key: string): HTMLElement | undefined => rows().find((row) => keyOf(row) === key);
  const remember = (): void => {
    order = rows().map((row) => ({ key: keyOf(row), section: sectionOf(row) }));
  };

  const unmark = (): void => {
    selected?.element.removeAttribute('data-selected');
    selected?.element.removeAttribute('tabindex');
  };
  const mark = (row: HTMLElement): void => {
    if (selected?.element !== row) unmark();
    const started = selected?.key === keyOf(row) && selected.started;
    selected = { key: keyOf(row), element: row, place: placeOf(row), answered: isAnswered(row), started };
    row.setAttribute('data-selected', '');
    row.setAttribute('tabindex', '-1');
    remember();
  };
  const select = (row: HTMLElement): void => {
    mark(row);
    writing = false;
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: 'nearest' });
  };
  const deselect = (): void => {
    const row = selected?.element;
    unmark();
    selected = null;
    writing = false;
    if (row && document.activeElement === row) row.blur();
  };

  /** D-4: the next row of the section without an answer, else the last such row before it. */
  const nextAfter = (key: string): HTMLElement | null => {
    const at = order.findIndex((row) => row.key === key);
    if (at === -1) return null;
    const now = new Map(rows().map((row) => [keyOf(row), row]));
    const waiting = (row: { key: string; section: string }): boolean => {
      const element = now.get(row.key);
      return row.section === order[at]!.section && element !== undefined && !isAnswered(element);
    };
    const next = order.slice(at + 1).find(waiting) ?? order.slice(0, at).reverse().find(waiting);
    return next ? now.get(next.key)! : null;
  };

  /** The row that stands now where the selected one stood, unless that one was answered or started. */
  const inPlaceOf = ({ key, place, started }: NonNullable<typeof selected>): HTMLElement | null => {
    const row = place && container.contains(place) ? place.querySelector<HTMLElement>(ROW) : null;
    if (!row || !isAnswered(row)) return row;
    return started || order.find((before) => before.key === key)?.section === 'home-needs' ? null : row;
  };

  const settle = (): void => {
    if (!selected) return;
    // A dialog over Home has the focus and gives it back itself.
    const covered = document.querySelector(DIALOG) !== null;
    const row = rowWithKey(selected.key);
    const answered = row !== undefined && isAnswered(row);
    if (row && (!answered || selected.answered)) {
      mark(row);
      const active = document.activeElement;
      const lost = nothingHasFocus() || (row.contains(active) && active!.matches(':disabled, fieldset:disabled *'));
      if (lost && !covered) select(row);
      return;
    }
    const instead = row ? null : inPlaceOf(selected);
    if (instead) {
      if (covered) mark(instead);
      else select(instead);
      return;
    }
    // It went without an answer from here while the person was writing: the next letters must not press keys on another row.
    const next = writing ? null : nextAfter(selected.key);
    if (!next) deselect();
    else if (covered) mark(next);
    else select(next);
  };

  const target = (name: KeyTarget, index?: number): HTMLElement | null => (selected ? keyTarget(selected.element, name, index) : null);
  /** The focus goes to the row first, or to the one question that had it: the button may go or be disabled by the press. */
  const press = (control: HTMLElement | null): void => {
    if (!control || !selected) return;
    const row = selected.element;
    const block = blockAround(control);
    if (block && block !== document.activeElement && row.contains(block) && block.contains(document.activeElement)) focusForKeys(block);
    else if (block === null || block !== document.activeElement) select(row);
    selected.started = control.dataset.key === 'start';
    control.click();
  };
  const move = (step: 1 | -1): void => {
    const all = rows();
    const at = selected ? all.indexOf(selected.element) : -1;
    const row = at === -1 ? all[0] : all[Math.min(all.length - 1, Math.max(0, at + step))];
    if (row) select(row);
  };
  const option = (index: number): HTMLElement | null => target('pick', index) ?? target('choice', index);

  const handlers = (): AnswerKeyHandlers => {
    const movable = rows().length > 0;
    return {
      disabled: document.querySelector(DIALOG) !== null
        || !(nothingHasFocus() || (selected !== null && selected.element.contains(document.activeElement))),
      rowDown: movable ? () => move(1) : undefined,
      rowUp: movable ? () => move(-1) : undefined,
      open: () => press(target('send') ?? target('open')),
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
      keepsEnter: (event) => selected === null
        || (event.target instanceof Element && event.target.closest('button, a, [role="button"]') !== null),
    };
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    // The drawer over Home leaves the focus on the row, and Escape is the drawer's then.
    if (event.isComposing || !(event.target instanceof HTMLElement) || document.querySelector(DIALOG)) return;
    const box = event.target.closest<HTMLElement>('[contenteditable="true"]');
    if (event.key === 'ArrowDown' && box && !event.defaultPrevented && box.textContent?.trim() === '') {
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || rows().length === 0) return;
      event.preventDefault();
      move(1);
    }
    if (event.key !== 'Escape') return;
    if (box) {
      // A kept draft locks nobody in. A menu of the box takes its Escape before this.
      if (!event.defaultPrevented) box.blur();
      return;
    }
    if (!selected?.element.contains(event.target)) return;
    // The card of a question has already prevented this Escape and left its field.
    if (event.defaultPrevented && isNotEditingFocus(event.target)) return;
    event.preventDefault();
    if (event.target === selected.element) deselect();
    else select(selected.element);
  };

  const onAnyKeyDown = (event: KeyboardEvent): void => {
    tabbing = event.key === 'Tab';
    const field = event.target instanceof Element && !isNotEditingFocus(event.target) && selected?.element.contains(event.target);
    // The Enter that ends an IME composition chooses a word; it does not send.
    writing = Boolean(field) && (event.key !== 'Enter' || event.isComposing);
  };
  const onAnyKeyUp = (): void => {
    tabbing = false;
  };
  const onFocusIn = (event: FocusEvent): void => {
    const to = event.target;
    if (!(to instanceof Element) || to === document.body || to.closest(DIALOG)) return;
    if (selected?.element.contains(to)) return;
    const row = to.closest<HTMLElement>(ROW);
    // The focus stays on the control that Tab reached.
    if (tabbing && row && container.contains(row)) mark(row);
    else deselect();
  };

  // A dialog hangs directly on the page: the focus it leaves behind goes to the row.
  const observer = new MutationObserver(settle);
  observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'data-answered'] });
  observer.observe(document.body, { childList: true });
  document.addEventListener('keydown', onAnyKeyDown, true);
  document.addEventListener('keyup', onAnyKeyUp, true);
  document.addEventListener('pointerdown', deselect, true);
  document.addEventListener('focusin', onFocusIn);

  return {
    handlers,
    onKeyDown,
    settle,
    dispose: () => {
      observer.disconnect();
      document.removeEventListener('keydown', onAnyKeyDown, true);
      document.removeEventListener('keyup', onAnyKeyUp, true);
      document.removeEventListener('pointerdown', deselect, true);
      document.removeEventListener('focusin', onFocusIn);
      deselect();
    },
  };
}

/** Registers the keys of Home while it is mounted; the result is the `onKeyDown` of `container`. */
export function useHomeKeys(container: RefObject<HTMLElement | null>): (event: ReactKeyboardEvent) => void {
  const keys = useRef<HomeKeys | null>(null);
  const drawerOpen = useDashboardStore((s) => s.drawer.issueId !== null);

  useEffect(() => {
    if (!container.current) return undefined;
    const created = createHomeKeys(container.current);
    keys.current = created;
    const off = answerShortcutDefs('home', created.handlers).map(registerShortcut);
    return () => {
      off.forEach((unregister) => unregister());
      created.dispose();
      keys.current = null;
    };
  }, [container]);

  // A closed drawer takes the focus that it had with it.
  useEffect(() => {
    if (!drawerOpen) keys.current?.settle();
  }, [drawerOpen]);

  return (event) => keys.current?.onKeyDown(event.nativeEvent);
}
