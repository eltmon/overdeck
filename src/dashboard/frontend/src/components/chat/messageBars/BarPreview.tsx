/** What a message bar stands for, shown beside it while it is pointed at or focused (PAN-7204). */
import type { CSSProperties } from 'react';
import type { ChatMessage } from '../chat-types';
import { formatTimestamp } from '../messagesTimeline/helpers';
import type { TimelineJumpState } from '../messagesTimeline/useTimelineJump';
import type { BarGroup } from './marks';
import { useTurnReply } from './useTurnReply';
import styles from './messageBars.module.css';

export function BarPreview({ group, jumpState, messages, pagePath, style }: {
  group: BarGroup;
  /** How the last jump went, when it was to this bar. */
  jumpState: TimelineJumpState | null;
  messages: readonly ChatMessage[];
  pagePath: string | null | undefined;
  style: CSSProperties;
}) {
  const { target, marks } = group;
  const reply = useTurnReply(target, messages, pagePath);
  const text = target.kind === 'compaction' ? 'Conversation compacted' : target.preview;
  return (
    <div className={styles.preview} style={style} role="tooltip">
      {target.bookmark && <div className={styles.previewBookmark}>{target.bookmark.label}</div>}
      {target.kind === 'agent' && <div className={styles.previewMeta}>From {target.senderName ?? 'another agent'}</div>}
      {text && <div className={styles.previewText}>{text}</div>}
      {reply && <div className={styles.previewReply}>{reply}</div>}
      <div className={styles.previewMeta}>
        <span className="font-mono-ui">{formatTimestamp(target.key[0])}</span>
        {marks.length > 1 && <span>{marks.length - 1} more {marks.length === 2 ? 'message' : 'messages'}</span>}
      </div>
      {jumpState === 'loading' && <div className={styles.previewMeta} role="status">Loading earlier messages…</div>}
      {jumpState === 'missing' && <div className={styles.previewMeta} role="status">This message was not found in the transcript.</div>}
    </div>
  );
}
