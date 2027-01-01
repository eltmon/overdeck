/**
 * PAN-8431 (D-4) — which elements Tab can reach inside a dialog, and "Tab goes round" in it. Used by
 * `Modal`, the model list and the issue window.
 */
const FOCUSABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable]:not([contenteditable="false"])';

function isTabStop(element: HTMLElement): boolean {
  return element.matches(FOCUSABLE)
    // The attribute, not `tabIndex`: browsers do not agree on `tabIndex` of an editable element.
    && !(Number(element.getAttribute('tabindex')) < 0)
    && !element.matches(':disabled')
    && element.closest('[hidden], [inert]') === null
    && element.checkVisibility?.({ visibilityProperty: true }) !== false;
}

/** The Tab stops of `container` in document order, also those in a shadow root (the plan of an issue is in one). */
export function focusableElements(container: HTMLElement | ShadowRoot): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('*')).flatMap((element) => [
    ...(isTabStop(element) ? [element] : []),
    ...(element.shadowRoot ? focusableElements(element.shadowRoot) : []),
  ]);
}

function activeElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

/** Tab on the last control goes to the first one, and Shift+Tab back. Any other key and place is left to the browser. */
export function wrapTab(event: { key: string; shiftKey: boolean; preventDefault(): void }, container: HTMLElement): void {
  if (event.key !== 'Tab') return;
  const items = focusableElements(container);
  const active = activeElement();
  const [from, to] = event.shiftKey ? [items[0], items.at(-1)] : [items.at(-1), items[0]];
  if (to && active !== from && active !== container) return;
  event.preventDefault();
  to?.focus();
}
