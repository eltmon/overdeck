/**
 * PAN-4498 WI-6: the bookmarks drawer list, opened from the header ⋯ menu's
 * Bookmarks item (PAN-5291). Both render nothing outside a ConversationBookmarksProvider.
 */
import { useState } from 'react';
import { Bookmark, Pencil, X } from 'lucide-react';
import { formatTimestamp } from '../messagesTimeline/helpers';
import { useConversationBookmarks } from './ConversationBookmarks';
import { isNativeShell } from '../../../lib/nativeShell';
import { MenuItemButton } from '../../shared/ContextMenu';
import { BOOKMARK_MESSAGE_KEYS } from './bookmarkShortcutTargets';
import { currentPlatform, formatSpec } from '../../../lib/shortcuts/keys';

/** The ⋯ menu's Bookmarks item: toggles the bookmarks drawer, then closes the menu. */
export function BookmarksMenuItem({ onDone }: { onDone: () => void }) {
  const ctx = useConversationBookmarks();
  if (!ctx) return null;
  const { listOpen, setListOpen, bookmarks } = ctx;
  return (
    <MenuItemButton
      role="menuitemcheckbox"
      aria-checked={listOpen}
      onClick={() => { setListOpen(!listOpen); onDone(); }}
    >
      <Bookmark size={14} />
      <span>Bookmarks</span>
      {bookmarks.length > 0 && <span className="ml-auto tabular-nums text-muted-foreground">{bookmarks.length}</span>}
    </MenuItemButton>
  );
}

function BookmarkRow({ messageId, label, messageCreatedAt, createdAt }: {
  messageId: string;
  label: string;
  messageCreatedAt: string | null;
  createdAt: string;
}) {
  const ctx = useConversationBookmarks();
  // The phone app (PAN-4837) reads bookmarks but cannot rename or remove them.
  const native = isNativeShell();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(label);
  if (!ctx) return null;

  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2 text-xs">
        {editing ? (
          <input
            aria-label="Rename bookmark"
            maxLength={200}
            autoFocus
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                const trimmed = value.trim();
                if (trimmed.length > 0 && trimmed !== label) void ctx.rename(messageId, trimmed);
                setEditing(false);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setValue(label);
                setEditing(false);
              }
            }}
            className="min-w-0 flex-1 rounded border border-border bg-background px-1.5 py-0.5 text-xs text-foreground"
          />
        ) : (
          <button
            type="button"
            className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left text-foreground hover:underline"
            onClick={() => ctx.jumpTo(messageId)}
          >
            {label}
          </button>
        )}
        <span className="text-muted-foreground">{formatTimestamp(messageCreatedAt ?? createdAt)}</span>
        {!editing && !native && (
          <button
            type="button"
            aria-label="Rename bookmark"
            className="shrink-0 border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
            onClick={() => { setValue(label); setEditing(true); }}
          >
            <Pencil size={12} />
          </button>
        )}
        {!native && (
          <button
            type="button"
            aria-label="Remove bookmark"
            className="shrink-0 border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
            onClick={() => void ctx.remove(messageId)}
          >
            <X size={12} />
          </button>
        )}
      </div>
      {ctx.missingMessageId === messageId && (
        <div className="text-[11px] text-muted-foreground">This message is not in the loaded transcript.</div>
      )}
    </li>
  );
}

export function BookmarksDrawer() {
  const ctx = useConversationBookmarks();
  if (!ctx || !ctx.listOpen) return null;
  const native = isNativeShell();
  const platform = currentPlatform();
  const keys = formatSpec(BOOKMARK_MESSAGE_KEYS[platform] ?? '', platform);

  return (
    <div className="max-h-60 overflow-y-auto border-b border-border px-3 py-1.5">
      {ctx.bookmarks.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          {native
            ? 'No bookmarks yet.'
            : `No bookmarks yet. Hover a message and click the bookmark icon beside it, or press ${keys} to bookmark the last message.`}
        </p>
      ) : (
        <ul role="list" aria-label="Bookmarks" className="flex flex-col gap-1">
          {ctx.bookmarks.map((bookmark) => (
            <BookmarkRow
              key={bookmark.messageId}
              messageId={bookmark.messageId}
              label={bookmark.label}
              messageCreatedAt={bookmark.messageCreatedAt}
              createdAt={bookmark.createdAt}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
