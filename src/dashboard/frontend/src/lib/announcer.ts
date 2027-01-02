/**
 * PAN-8432 — says something to a screen reader, without showing it.
 *
 * One hidden live region on `document.body`. It is a plain module and not a React component, so the
 * dashboard, the separate windows and the phone page all have it. What Orca 46.1 was measured to do:
 *
 *  - It speaks a `<p>` that is appended to an `aria-live="polite"` node, also while a text field has the
 *    focus. It does not speak `role="status"`, so the node has no role.
 *  - It keeps silent when a text is identical to the one before. A no-break space at the end makes it new.
 */
const SPEAK_AFTER_MS = 250;
const REMOVE_AFTER_MS = 3_000;
const KEPT_KEYS = 500;

let node: HTMLElement | null = null;
let lastText = '';
/** Keys that were spoken, or that wait to be. The oldest comes first. */
const knownKeys = new Set<string>();
/** What waits to be spoken, by its key. */
const queued = new Map<string, ReturnType<typeof setTimeout>>();

function rememberKey(key: string): void {
  knownKeys.delete(key);
  knownKeys.add(key);
  if (knownKeys.size > KEPT_KEYS) knownKeys.delete(knownKeys.values().next().value!);
}

/** Makes the live region. A screen reader must know the node before its text comes. Safe to call twice. */
export function installAnnouncer(): void {
  if (typeof document === 'undefined' || node?.isConnected) return;
  node = document.createElement('div');
  node.setAttribute('aria-live', 'polite');
  node.className = 'sr-only';
  node.dataset.testid = 'announcer';
  document.body.append(node);
}

function speak(text: string): void {
  if (typeof document === 'undefined') return;
  installAnnouncer();
  lastText = text === lastText ? `${text}\u00a0` : text;
  const line = document.createElement('p');
  line.textContent = lastText;
  node!.append(line);
  setTimeout(() => line.remove(), REMOVE_AFTER_MS);
}

/** Speaks `text` once for each `key`; a known key is ignored. Without a key it always speaks. */
export function announce(text: string, key?: string): void {
  if (typeof document === 'undefined') return;
  if (key === undefined) {
    setTimeout(() => speak(text), SPEAK_AFTER_MS);
    return;
  }
  if (knownKeys.has(key)) return;
  rememberKey(key);
  queued.set(key, setTimeout(() => {
    queued.delete(key);
    speak(text);
  }, SPEAK_AFTER_MS));
}

/** The event of `key` is spoken elsewhere, for example by a toast: take it back and remember it. */
export function markAnnounced(key: string): void {
  if (typeof document === 'undefined') return;
  clearTimeout(queued.get(key));
  queued.delete(key);
  rememberKey(key);
}

export function resetAnnouncerForTests(): void {
  for (const timer of queued.values()) clearTimeout(timer);
  queued.clear();
  knownKeys.clear();
  lastText = '';
  node?.remove();
  node = null;
}
