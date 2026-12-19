/** PAN-6825: the "N hidden by <filter> · Show all" control above the conversation list. */
import { CONVERSATION_ORIGIN_FILTER_LABELS, type ConversationOriginFilter } from '../palette-conversation-hits';

interface ConversationOriginNoticeProps {
  filter: ConversationOriginFilter;
  count: number;
  onShowAll?: () => void;
}

export function ConversationOriginNotice({ filter, count, onShowAll }: ConversationOriginNoticeProps) {
  if (count === 0 || !onShowAll) return null;
  return (
    <button
      type="button"
      data-testid="conversation-origin-hidden"
      onClick={onShowAll}
      className="block w-full truncate px-2 py-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
    >
      {count} hidden by {CONVERSATION_ORIGIN_FILTER_LABELS[filter]} · <span className="text-foreground underline">Show all</span>
    </button>
  );
}
