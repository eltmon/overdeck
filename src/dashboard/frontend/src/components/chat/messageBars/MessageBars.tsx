/**
 * Message bars (PAN-7204): a column of small lines in the left margin of a
 * conversation, one for each message, to see where they are and to jump to them.
 * Scrolling changes only this component: it alone reads the visible range.
 */
import { useRef, useState, useSyncExternalStore, type KeyboardEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { ChatMessage, CompactBoundary } from '../chat-types';
import { useConversationBookmarks } from '../bookmarks/ConversationBookmarks';
import { barsInRange, buildMarks, groupMarks, neighbourMark, type BarGroup } from './marks';
import type { BarJump } from './useBarJump';
import { useBarsFit } from './useBarsFit';
import type { VisibleRangeStore } from './visibleRange';
import styles from './messageBars.module.css';

const MIN_MARKS = 3;
const INCOMPLETE = 'Older messages are not listed until they are loaded';

function nameOf({ target, marks }: BarGroup): string {
  const text = target.preview;
  const name = target.bookmark ? `Jump to bookmark: ${target.bookmark.label}`
    : target.kind === 'compaction' ? 'Jump to compaction'
    : target.kind === 'handoff' ? `Jump to handoff: ${text}`
    : target.kind === 'agent' ? `Jump to message from ${target.senderName ?? 'another agent'}: ${text}`
    : `Jump to message: ${text}`;
  return marks.length > 1 ? `${name} and ${marks.length - 1} more` : name;
}

export interface MessageBarsProps {
  scrollRef: RefObject<HTMLElement | null>;
  visibleRange: VisibleRangeStore;
  messages: readonly ChatMessage[];
  compactBoundaries: readonly CompactBoundary[] | undefined;
  /** Older rows exist that the browser has not loaded. */
  hasOlder: boolean;
  jump: BarJump;
}

export function MessageBars({ scrollRef, visibleRange, messages, compactBoundaries, hasOlder, jump }: MessageBarsProps) {
  const fit = useBarsFit(scrollRef);
  const bookmarks = useConversationBookmarks()?.bookmarks ?? [];
  const input = { outline: [], messages, compactBoundaries: compactBoundaries ?? [], bookmarks };
  const marks = fit.visible ? buildMarks(input) : [];
  const step = (direction: 'previous' | 'next') => {
    const mark = neighbourMark(buildMarks(input), { range: visibleRange.get(), currentId: jump.request?.messageId ?? null }, direction);
    if (mark) jump.jumpTo(mark);
  };
  if (marks.length < MIN_MARKS) return null;
  return (
    <BarsColumn
      groups={groupMarks(marks, fit.capacity)}
      visibleRange={visibleRange}
      incomplete={hasOlder}
      jump={jump}
      onStep={step}
    />
  );
}

function BarsColumn({ groups, visibleRange, incomplete, jump, onStep }: {
  groups: readonly BarGroup[];
  visibleRange: VisibleRangeStore;
  incomplete: boolean;
  jump: BarJump;
  onStep: (direction: 'previous' | 'next') => void;
}) {
  const barsRef = useRef<HTMLDivElement>(null);
  /** The bar that was focused last: the column is one tab stop. */
  const [stopId, setStopId] = useState<string | null>(null);
  // A string, so that a scroll within the same bars renders nothing.
  const onScreen = useSyncExternalStore(visibleRange.subscribe, () => {
    const { from, to } = barsInRange(groups, visibleRange.get());
    return `${from}:${to}`;
  });
  const [from, to] = onScreen.split(':').map(Number) as [number, number];
  const jumped = groups.findIndex((group) => group.marks.some((mark) => mark.messageId === jump.request?.messageId));
  const current = jumped >= from && jumped <= to ? jumped : to >= from ? from : -1;
  const focused = groups.findIndex((group) => group.target.messageId === stopId);
  const tabStop = focused >= 0 ? focused : current >= 0 ? current : groups.length - 1;

  const onKeyDown = (event: KeyboardEvent) => {
    const at = groups.findIndex((group) => group.target.messageId === (event.target as HTMLElement).dataset.bar);
    if (at === -1) return;
    const next = event.key === 'ArrowUp' ? at - 1
      : event.key === 'ArrowDown' ? at + 1
      : event.key === 'Home' ? 0
      : event.key === 'End' ? groups.length - 1
      : null;
    if (next === null) {
      if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    barsRef.current?.querySelectorAll<HTMLElement>('[data-bar]')[Math.min(groups.length - 1, Math.max(0, next))]?.focus();
  };

  return (
    <nav className={styles.column} aria-label="Messages in this conversation" data-testid="message-bars">
      <button type="button" className={styles.step} aria-label="Previous message" title="Previous message" onClick={() => onStep('previous')}>
        <ChevronUp size={14} />
      </button>
      {incomplete && <div className={styles.incomplete} role="img" aria-label={INCOMPLETE} title={INCOMPLETE} />}
      <div ref={barsRef} onKeyDown={onKeyDown}>
        {groups.map((group, i) => {
          const { target } = group;
          return (
            <button
              key={target.messageId}
              type="button"
              className={styles.bar}
              data-bar={target.messageId}
              data-kind={target.kind}
              data-bookmarked={target.bookmark ? 'true' : undefined}
              data-on-screen={i >= from && i <= to ? 'true' : undefined}
              aria-label={nameOf(group)}
              aria-current={i === current ? 'true' : undefined}
              tabIndex={i === tabStop ? 0 : -1}
              onFocus={() => setStopId(target.messageId)}
              onClick={() => jump.jumpTo(target)}
            >
              <span className={styles.line} />
              {group.hasBookmark && !target.bookmark && <span className={styles.tick} data-testid="bookmark-tick" />}
            </button>
          );
        })}
      </div>
      <button type="button" className={styles.step} aria-label="Next message" title="Next message" onClick={() => onStep('next')}>
        <ChevronDown size={14} />
      </button>
    </nav>
  );
}
