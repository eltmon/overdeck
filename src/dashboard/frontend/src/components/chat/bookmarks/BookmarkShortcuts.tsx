/**
 * PAN-6351 WI-7 (D-11, D-12): registers this conversation panel's two
 * bookmark shortcuts — bookmark the focused or last message, and show/hide
 * the bookmarks list. Renders nothing.
 */
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { toast } from 'sonner';
import type { ChatMessage } from '../chat-types';
import { defaultBookmarkLabel, useConversationBookmarks } from './ConversationBookmarks';
import {
  BOOKMARK_MESSAGE_KEYS,
  BOOKMARKS_LIST_KEYS,
  focusedMessageId,
  isBookmarkableMessage,
  isShortcutTargetPanel,
  lastBookmarkableMessage,
} from './bookmarkShortcutTargets';
import { useShortcut, type ShortcutDef } from '../../../lib/shortcuts/registry';

export function BookmarkShortcuts({ rootRef, messages, streaming, canAdd }: {
  rootRef: RefObject<Element | null>;
  messages: readonly ChatMessage[];
  streaming: boolean;
  canAdd: boolean;
}) {
  const ctx = useConversationBookmarks();

  const stateRef = useRef({ ctx, messages, streaming });
  // Refs may not be written during render (Rules of React); sync after commit instead.
  useEffect(() => {
    stateRef.current = { ctx, messages, streaming };
  });

  const bookmarkDef = useMemo<ShortcutDef | null>(() => {
    if (!ctx) return null;
    return {
      id: 'conversation.bookmark-message',
      keys: BOOKMARK_MESSAGE_KEYS,
      scope: 'global',
      label: 'Bookmark message',
      group: 'Conversation',
      when: (event) => isShortcutTargetPanel(rootRef.current, event),
      run: async (event) => {
        const { ctx: currentCtx, messages: currentMessages, streaming: currentStreaming } = stateRef.current;
        if (!currentCtx) return;
        const focusedId = focusedMessageId(rootRef.current, event);
        const focused = focusedId ? currentMessages.find((message) => message.id === focusedId) : undefined;
        const target = focused && isBookmarkableMessage(focused, currentStreaming)
          ? focused
          : lastBookmarkableMessage(currentMessages, currentStreaming);
        if (!target) {
          toast('No message to bookmark yet');
          return;
        }
        const existing = currentCtx.byMessageId.get(target.id);
        if (existing) {
          toast(`Already bookmarked: ${existing.label}`);
          return;
        }
        const label = defaultBookmarkLabel(target.text);
        if (await currentCtx.add(target.id, label, target.createdAt)) toast.success(`Bookmarked: ${label}`);
      },
    };
  }, [ctx, rootRef]);

  const listDef = useMemo<ShortcutDef | null>(() => {
    if (!ctx) return null;
    return {
      id: 'conversation.bookmarks-list',
      keys: BOOKMARKS_LIST_KEYS,
      scope: 'global',
      label: 'Show or hide bookmarks',
      group: 'Conversation',
      when: (event) => isShortcutTargetPanel(rootRef.current, event),
      run: () => {
        const currentCtx = stateRef.current.ctx;
        currentCtx?.setListOpen(!currentCtx.listOpen);
      },
    };
  }, [ctx, rootRef]);

  useShortcut(canAdd ? bookmarkDef : null);
  useShortcut(listDef);

  return null;
}
