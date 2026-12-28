/**
 * Back from the settings returns to the same place in the conversation (PAN-7826).
 *
 * `/settings` replaces the Command Deck, so Back mounts the timeline again, which then starts at the
 * newest message. A settings link therefore notes in the history entry of the conversation which
 * message was where, and the timeline goes there after Back.
 *
 * An import leaf: `deckHistory` uses it.
 */
export interface TranscriptReturn {
  readonly conversationName: string;
  readonly messageId: string;
  /** Distance of the message from the top of the scroll container. */
  readonly offsetTop: number;
}

export const TIMELINE_SCROLL_SELECTOR = '[data-testid="messages-timeline-scroll"]';

/** `nonce` tells two visits by Back apart. */
type PendingReturn = TranscriptReturn & { readonly nonce: number };

let pending: PendingReturn | null = null;

function readEntry(): PendingReturn | null {
  const entry = (window.history.state as { transcriptReturn?: Partial<TranscriptReturn> } | null)?.transcriptReturn;
  return typeof entry?.conversationName === 'string' && typeof entry.messageId === 'string' && typeof entry.offsetTop === 'number'
    ? { ...(entry as TranscriptReturn), nonce: Date.now() }
    : null;
}

// Read at the event itself: by the time the timeline is mounted, the entry's state may be replaced.
window.addEventListener('popstate', () => { pending = readEntry(); });

/** Note in the current history entry where the message around `element` is. Call it before the navigation. */
export function saveTranscriptReturn(element: Element, conversationName: string): void {
  const message = element.closest<HTMLElement>('[data-message-id]');
  const scroll = element.closest(TIMELINE_SCROLL_SELECTOR);
  if (!message?.dataset.messageId || !scroll) return;
  const transcriptReturn: TranscriptReturn = {
    conversationName,
    messageId: message.dataset.messageId,
    offsetTop: message.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
  };
  window.history.replaceState({ ...window.history.state, transcriptReturn }, '');
}

/** The place Back returns to in this conversation. */
export function transcriptReturnFor(conversationName: string | undefined): PendingReturn | null {
  return pending?.conversationName === conversationName ? pending : null;
}

/** The timeline has read its place: a later mount starts at the newest message. */
export function forgetTranscriptReturn(conversationName: string | undefined): void {
  if (!transcriptReturnFor(conversationName)) return;
  // Off the entry too: a later Back to it must not return to this old place.
  window.history.replaceState(withoutTranscriptReturn(window.history.state), '');
}

/** The history state for a new visit: the place belongs to the visit it was saved in. */
export function withoutTranscriptReturn(state: unknown): object {
  pending = null;
  const { transcriptReturn: _left, ...rest } = (state ?? {}) as { transcriptReturn?: unknown };
  return rest;
}
