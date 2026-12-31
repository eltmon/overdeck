/**
 * PAN-8037 (D-2) — a key presses the real button. A control that a key uses carries
 * `data-key`, the answer part of one question carries `data-key-block`, and a block that stays
 * on the page after its answer was sent carries `data-answered` until the send fails.
 * Home and the drawer find the control for a key here. Plain DOM, no state.
 */
export type KeyTarget = 'start' | 'approve' | 'reply' | 'send' | 'open' | 'pick' | 'choice';

const BLOCK = '[data-key-block]';
/** These belong to the whole row or drawer, not to one question. */
const OF_SURFACE: ReadonlySet<KeyTarget> = new Set(['start', 'open']);

/** `:disabled` counts a disabled `fieldset` around the control too; `aria-disabled` is `busy` of `RowButton`. */
function isEnabled(control: HTMLElement): boolean {
  return !control.matches(':disabled, fieldset:disabled *') && control.getAttribute('aria-disabled') !== 'true';
}

/** The block of `surface` with the focus, else its first block without `data-answered`. */
function blockOf(surface: Element): Element | null {
  const active = document.activeElement;
  const focused = active?.closest(BLOCK);
  // `focusForKeys` leaves the focus on a block whose answer was then sent: the next key is for the next question.
  const done = focused === active && focused?.hasAttribute('data-answered');
  if (focused && !done && surface.contains(focused)) return focused;
  return surface.querySelector(`${BLOCK}:not([data-answered])`);
}

/**
 * The enabled control in the block with the focus, else in the first block without `data-answered`.
 * 'start' and 'open' are searched in the whole surface. `index` counts from 0, over disabled controls too.
 */
export function keyTarget(surface: Element, name: KeyTarget, index?: number): HTMLElement | null {
  const place = OF_SURFACE.has(name) ? surface : blockOf(surface);
  const controls = Array.from(place?.querySelectorAll<HTMLElement>(`[data-key="${name}"]`) ?? []);
  if (index === undefined) return controls.find(isEnabled) ?? null;
  const control = controls[index];
  return control && isEnabled(control) ? control : null;
}

/** True when the row, or every question in it, is answered. A row without a question is not. */
export function isAnswered(row: Element): boolean {
  if (row.hasAttribute('data-answered')) return true;
  const blocks = Array.from(row.querySelectorAll(BLOCK));
  return blocks.length > 0 && blocks.every((block) => block.hasAttribute('data-answered'));
}

/** The question that `element` belongs to. */
export function blockAround(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>(BLOCK) ?? null;
}

/** Gives the focus to an element that has none of its own, for as long as it keeps it: a later click there must not focus it. */
export function focusForKeys(element: HTMLElement): void {
  element.setAttribute('tabindex', '-1');
  element.classList.add('outline-none');
  element.addEventListener('blur', () => element.removeAttribute('tabindex'), { once: true });
  element.focus();
}
