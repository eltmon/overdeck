/**
 * The needs-you reveal channel (PAN-4199 WI-16; restored from the PAN-3917
 * cut, where it was `requestRevealOpenQuestions`).
 *
 * The app header's indicator and the Flywheel page live in different trees, so
 * "show me what needs me" cannot be a prop. The indicator sets a one-shot flag
 * and wakes every listener; the page consumes it, selects the Status tab, and
 * scrolls the needs-you block into view. The flag is one-shot on purpose — a
 * second page mounting later must not re-trigger a reveal nobody asked for.
 *
 * A request may name one needs-you row by its key (`needsYouRows` key), so a
 * Needs-you item lands on its own card instead of the block's top.
 */
let pending = false;
let pendingKey: string | null = null;

const listeners = new Set<() => void>();

export function requestRevealNeedsYou(rowKey?: string): void {
  pending = true;
  pendingKey = rowKey ?? null;
  listeners.forEach((listener) => listener());
}

/** At most once per request: reading it clears the flag. Null when nothing was requested. */
export function consumePendingReveal(): { rowKey: string | null } | null {
  if (!pending) return null;
  const rowKey = pendingKey;
  pending = false;
  pendingKey = null;
  return { rowKey };
}

export function subscribeRevealNeedsYou(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
