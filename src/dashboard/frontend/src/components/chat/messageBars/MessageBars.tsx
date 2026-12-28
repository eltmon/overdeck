/**
 * Message bars (PAN-7204): a column of small lines in the left margin of a
 * conversation, one for each message, to see where they are and to jump to them.
 * Scrolling changes only this component: it alone reads the visible range.
 */
import { isNewQuestion, type QuestionRow } from '@overdeck/contracts';
import { useRef, useState, useSyncExternalStore, type KeyboardEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { ChatMessage, CompactBoundary } from '../chat-types';
import { useConversationBookmarks } from '../bookmarks/ConversationBookmarks';
import { useConversationQuestions } from '../questions/ConversationQuestions';
import { BarPreview } from './BarPreview';
import { barsInRange, buildMarks, groupMarks, neighbourMark, type AnswerState, type AskMark, type BarGroup } from './marks';
import { MessageBarShortcuts } from './MessageBarShortcuts';
import type { BarJump } from './useBarJump';
import { BAR_HEIGHT_PX, useBarsFit } from './useBarsFit';
import { useConversationOutline } from './useConversationOutline';
import type { VisibleRangeStore } from './visibleRange';
import styles from './messageBars.module.css';

const MIN_MARKS = 3;
const INCOMPLETE = 'Older messages are not listed until they are loaded';

function nameOf({ target, marks }: BarGroup): string {
  const text = target.preview;
  const name = target.bookmark ? `Jump to bookmark: ${target.bookmark.label}`
    : target.kind === 'compaction' ? 'Jump to compaction'
    : target.kind === 'handoff' ? `Jump to handoff: ${text}`
    : target.kind === 'question' ? `Jump to question: ${text}`
    : target.kind === 'agent' ? `Jump to message from ${target.senderName ?? 'another agent'}: ${text}`
    : `Jump to message: ${text}`;
  const answer = target.answer === 'waits' ? '. It waits for you' : target.answer === 'new' ? '. It has a new answer' : '';
  return marks.length > 1 ? `${name}${answer} and ${marks.length - 1} more` : `${name}${answer}`;
}

/** The parts of a message have one bar: what waits wins over what is new (PAN-7670). */
function answersOf(rows: readonly QuestionRow[]): Map<string, AnswerState> {
  const answers = new Map<string, AnswerState>();
  for (const row of rows) {
    if (row.asks) continue;
    if (row.waits) answers.set(row.messageId, 'waits');
    else if (isNewQuestion(row) && !answers.has(row.messageId)) answers.set(row.messageId, 'new');
  }
  return answers;
}

/** The reports that wait: they answer no message, so they have a bar of their own (PAN-7734). */
const asksOf = (rows: readonly QuestionRow[]): AskMark[] =>
  rows.flatMap(({ asks, waits, messageId, at, position }) => (asks && waits ? [{ messageId, at, position, question: waits.question }] : []));

export interface MessageBarsProps {
  conversationName: string;
  /** Set for the panel of an agent session. */
  agentId?: string | undefined;
  scrollRef: RefObject<HTMLElement | null>;
  visibleRange: VisibleRangeStore;
  messages: readonly ChatMessage[];
  compactBoundaries: readonly CompactBoundary[] | undefined;
  /** What is loaded: `hasOlder` when the browser does not have the oldest rows. */
  history?: { hasOlder: boolean; transcript?: string | undefined; pagePath?: string | null } | undefined;
  jump: BarJump;
}

export function MessageBars({ conversationName, agentId, scrollRef, visibleRange, messages, compactBoundaries, history, jump }: MessageBarsProps) {
  const fit = useBarsFit(scrollRef);
  const hasOlder = history?.hasOlder === true;
  const outline = useConversationOutline({
    name: conversationName, agentId, transcript: history?.transcript, messages, hasOlder, enabled: fit.visible,
  });
  const bookmarks = useConversationBookmarks()?.bookmarks ?? [];
  const questions = useConversationQuestions()?.rows ?? [];
  const answers = answersOf(questions);
  const asks = asksOf(questions);
  const marksOf = (rows: typeof outline.rows) => buildMarks({ outline: rows, messages, compactBoundaries: compactBoundaries ?? [], bookmarks, answers, asks });
  const marks = fit.visible ? marksOf(outline.rows) : [];
  const neighbourIn = (rows: typeof outline.rows, direction: 'previous' | 'next') =>
    neighbourMark(marksOf(rows), { range: visibleRange.get(), currentId: jump.request?.messageId ?? null }, direction);
  const step = async (direction: 'previous' | 'next') => {
    let mark = neighbourIn(outline.rows, direction);
    // Without a column nothing has read the outline yet, so an older message can be missing here.
    if (!mark && direction === 'previous' && hasOlder && !outline.wasRead) mark = neighbourIn(await outline.load(), direction);
    if (mark) jump.jumpTo(mark);
  };
  const shortcuts = <MessageBarShortcuts insideRef={scrollRef} onStep={(direction) => void step(direction)} />;
  if (marks.length < MIN_MARKS) return shortcuts;
  return (
    <>
    {shortcuts}
    <BarsColumn
      groups={groupMarks(marks, fit.capacity)}
      visibleRange={visibleRange}
      incomplete={hasOlder && !outline.complete}
      jump={jump}
      onStep={(direction) => void step(direction)}
      messages={messages}
      pagePath={history?.pagePath}
    />
    </>
  );
}

function BarsColumn({ groups, visibleRange, incomplete, jump, onStep, messages, pagePath }: {
  groups: readonly BarGroup[];
  visibleRange: VisibleRangeStore;
  incomplete: boolean;
  jump: BarJump;
  onStep: (direction: 'previous' | 'next') => void;
  messages: readonly ChatMessage[];
  pagePath: string | null | undefined;
}) {
  const barsRef = useRef<HTMLDivElement>(null);
  /** The bar that was focused last: the column is one tab stop. */
  const [stopId, setStopId] = useState<string | null>(null);
  /** The bar that is pointed at, or focused with the keyboard. */
  const [previewId, setPreviewId] = useState<string | null>(null);
  // A string, so that a scroll within the same bars renders nothing.
  const onScreen = useSyncExternalStore(visibleRange.subscribe, () => {
    const { from, to } = barsInRange(groups, visibleRange.get());
    return `${from}:${to}`;
  });
  const [from, to] = onScreen.split(':').map(Number) as [number, number];
  const jumped = groups.findIndex((group) => group.marks.some((mark) => mark.messageId === jump.request?.messageId));
  const current = jumped >= from && jumped <= to ? jumped : to >= from ? from : -1;
  const focused = groups.findIndex((group) => group.target.messageId === stopId);
  const previewed = groups.findIndex((group) => group.target.messageId === previewId);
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
      <div ref={barsRef} className={styles.bars} onKeyDown={onKeyDown} onPointerLeave={() => setPreviewId(null)} onBlur={() => setPreviewId(null)}>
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
              data-answer={target.answer}
              data-on-screen={i >= from && i <= to ? 'true' : undefined}
              aria-label={nameOf(group)}
              aria-current={i === current ? 'true' : undefined}
              tabIndex={i === tabStop ? 0 : -1}
              onPointerEnter={() => setPreviewId(target.messageId)}
              onFocus={(event) => {
                setStopId(target.messageId);
                if (event.currentTarget.matches(':focus-visible')) setPreviewId(target.messageId);
              }}
              onClick={() => jump.jumpTo(target)}
            >
              <span className={styles.line} />
              {group.hasBookmark && (!target.bookmark || target.answer) && <span className={styles.tick} data-testid="bookmark-tick" />}
            </button>
          );
        })}
        {previewed >= 0 && (
          <BarPreview
            group={groups[previewed]!}
            jumpState={jump.request?.messageId === previewId ? jump.state : null}
            messages={messages}
            pagePath={pagePath}
            // It opens towards the middle of the column, so it stays inside the timeline.
            style={previewed < groups.length / 2 ? { top: previewed * BAR_HEIGHT_PX } : { bottom: (groups.length - 1 - previewed) * BAR_HEIGHT_PX }}
          />
        )}
      </div>
      <button type="button" className={styles.step} aria-label="Next message" title="Next message" onClick={() => onStep('next')}>
        <ChevronDown size={14} />
      </button>
    </nav>
  );
}
