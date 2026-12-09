/**
 * PAN-6351 WI-6 (D-9, D-10): the pure pieces behind the bookmark shortcuts —
 * which messages are bookmarkable, which panel a keydown targets, and which
 * message the focus element names. No React, so these are plain unit tests.
 */
import { isReviewerContextMessage, isSummaryForkMessage, parseSlashCommandMessage } from '@overdeck/contracts';
import type { ChatMessage } from '../chat-types';
import { focusElementOf } from '../../../lib/shortcuts/registry';
import type { ShortcutKeys } from '../../../lib/shortcuts/keys';

export const BOOKMARK_MESSAGE_KEYS: ShortcutKeys = { mac: 'Ctrl+Alt+B', other: 'Ctrl+Alt+B' };
export const BOOKMARKS_LIST_KEYS: ShortcutKeys = { mac: 'Ctrl+Alt+Shift+B', other: 'Ctrl+Alt+Shift+B' };

/** D-10: every skip rule for the bookmark-message shortcut's fallback target. */
export function isBookmarkableMessage(message: ChatMessage, streaming: boolean): boolean {
  if (message.role !== 'user' && message.role !== 'assistant') return false;
  if (message.id.startsWith('optimistic-')) return false;
  if (message.deliveryState === 'subagent' || message.deliveryState === 'held' || message.deliveryState === 'scheduled') return false;
  if (message.role === 'user') {
    if (parseSlashCommandMessage(message.text)) return false;
    if (isSummaryForkMessage(message.text)) return false;
    if (isReviewerContextMessage(message.text)) return false;
  }
  if (message.role === 'assistant' && streaming && !message.completedAt) return false;
  return true;
}

/** D-10: the last bookmarkable message, scanning from the end. */
export function lastBookmarkableMessage(messages: readonly ChatMessage[], streaming: boolean): ChatMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (isBookmarkableMessage(message, streaming)) return message;
  }
  return null;
}

let activeConversationPanel: Element | null = null;

/** D-9 step 3: remember the last conversation panel the user pointed at or focused. */
export function markActiveConversationPanel(el: Element | null): void {
  activeConversationPanel = el;
}

/** Releases the module-level reference on unmount, but only if `el` still holds it. */
export function clearActiveConversationPanelIfCurrent(el: Element | null): void {
  if (activeConversationPanel === el) activeConversationPanel = null;
}

/** D-9: whether a shortcut def's `root` is the right conversation panel for `event`. */
export function isShortcutTargetPanel(root: Element | null, event: KeyboardEvent): boolean {
  if (!root || !root.isConnected) return false;
  const focus = focusElementOf(event);
  const focusedPanel = focus?.closest('[data-conversation-panel]') ?? null;
  if (focusedPanel) return focusedPanel === root;
  if (activeConversationPanel && activeConversationPanel.isConnected) return activeConversationPanel === root;
  return true;
}

/** D-10: the focused message's id, only when it is inside `root`. */
export function focusedMessageId(root: Element | null, event: KeyboardEvent): string | null {
  if (!root) return null;
  const focus = focusElementOf(event);
  const messageEl = focus?.closest('[data-message-id]') ?? null;
  if (!messageEl || !root.contains(messageEl)) return null;
  return messageEl.getAttribute('data-message-id');
}
