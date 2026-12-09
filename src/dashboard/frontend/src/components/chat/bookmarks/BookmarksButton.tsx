/**
 * PAN-6351 WI-4: the conversation header's Bookmarks button — opens or closes
 * the bookmarks drawer and shows how many bookmarks exist.
 */
import { Bookmark } from 'lucide-react';
import { useConversationBookmarks } from './ConversationBookmarks';
import { BOOKMARKS_LIST_KEYS } from './bookmarkShortcutTargets';
import { currentPlatform, formatSpec } from '../../../lib/shortcuts/keys';
import styles from '../../CommandDeck/styles/command-deck.module.css';

export function BookmarksButton() {
  const ctx = useConversationBookmarks();
  if (!ctx) return null;
  const count = ctx.bookmarks.length;
  const platform = currentPlatform();
  const spec = BOOKMARKS_LIST_KEYS[platform] ?? '';
  return (
    <button
      type="button"
      className={styles.conversationAboutToggle}
      onClick={() => ctx.setListOpen(!ctx.listOpen)}
      aria-label={count > 0 ? `Bookmarks, ${count} saved` : 'Bookmarks'}
      aria-expanded={ctx.listOpen}
      title={`Show or hide bookmarks (${formatSpec(spec, platform)})`}
    >
      <Bookmark size={14} />
      <span className={styles.bookmarksButtonLabel}>Bookmarks</span>
      {count > 0 && (
        <span className="rounded-sm border border-border px-1 text-[11px] tabular-nums text-muted-foreground">{count}</span>
      )}
    </button>
  );
}
