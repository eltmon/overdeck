/** The questions of a conversation with their answers, newest first (PAN-7670). A click goes to the answer. */
import { useEffect, useRef, useState } from 'react';
import { isNewQuestion, type QuestionRow } from '@overdeck/contracts';
import { formatTimestamp } from '../messagesTimeline/helpers';
import type { ConversationQuestionsValue, QuestionsFilter, QuestionTarget } from './ConversationQuestions';
import styles from './questions.module.css';

/** A conversation can have thousands of questions: the older ones are drawn when they are asked for. */
const PAGE_MESSAGES = 200;

const DOUBTS = { part: 'Not sure this was one of your questions', shared: 'Answered together with other messages' } as const;

/** The rows of each message, newest message first. The parts of a message keep the order of its answer. */
function byMessage(rows: readonly QuestionRow[]): QuestionRow[][] {
  const messages: QuestionRow[][] = [];
  for (const row of rows) {
    const last = messages.at(-1);
    if (last?.[0]!.messageId === row.messageId) last.push(row);
    else messages.push([row]);
  }
  return messages.reverse();
}

export function QuestionsList({ questions }: { questions: ConversationQuestionsValue }) {
  const { rows, counts, filter, keptNew, open, close, buttonRef, jump, jumpTo, tracksSeen, markDone, doneFailed } = questions;
  const listRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState({ filter, messages: PAGE_MESSAGES });
  const shownMessages = page.filter === filter ? page.messages : PAGE_MESSAGES;

  useEffect(() => { listRef.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!listRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [buttonRef, close]);

  const matching = filter === 'all' ? rows
    : filter === 'new' ? rows.filter((row) => isNewQuestion(row) || keptNew.has(row.id))
    : rows.filter((row) => row.waits);
  const messages = byMessage(matching);
  const filters: Array<[QuestionsFilter, string]> = [
    ['all', 'All'],
    ...(tracksSeen ? [['new', `New ${counts.fresh}`] as [QuestionsFilter, string]] : []),
    ['waits', `Waits for me ${counts.waiting}`],
  ];
  const noteOf = (row: QuestionRow, target: QuestionTarget): string | null => {
    if (target === 'waits' && row.waits && row.waits.messageId === doneFailed) return 'Could not save this. Try again.';
    if (!jump || jump.row.id !== row.id || jump.target !== target) return null;
    if (jump.state === 'loading') return 'Loading earlier messages…';
    if (jump.state !== 'missing') return null;
    return jump.answerTo === null ? 'This message is no longer in the conversation' : 'This answer is no longer in the conversation';
  };
  const onDone = markDone && ((messageId: string) => {
    markDone(messageId);
    // The button goes away with the line.
    listRef.current?.focus({ preventScroll: true });
  });
  const rowOf = (row: QuestionRow, isBelowMessage: boolean) => (
    <Row key={row.id} row={row} isBelowMessage={isBelowMessage} target={filter === 'waits' || row.asks ? 'waits' : 'answer'} noteOf={noteOf} jumpTo={jumpTo} onDone={onDone} />
  );

  return (
    <div
      ref={listRef}
      className={styles.list}
      role="dialog"
      aria-label="My questions"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close({ returnFocus: true });
      }}
    >
      <div className={styles.head}>
        <span className={styles.title}>My questions</span>
        <span className={styles.muted}>newest first</span>
      </div>
      <div className={styles.filters} role="group" aria-label="Show">
        {filters.map(([key, name]) => (
          <button key={key} type="button" className={styles.filter} aria-pressed={filter === key} onClick={() => open(key)}>{name}</button>
        ))}
      </div>
      <div className={styles.rows}>
        {messages.length === 0 && <p className={styles.empty}>Nothing here.</p>}
        {messages.slice(0, shownMessages).map((parts) => {
          const first = parts[0]!;
          if (filter !== 'all' || !first.part) return parts.map((row) => rowOf(row, false));
          const note = noteOf(first, 'message');
          return (
            <div key={first.messageId}>
              <div className={styles.row}>
                <button type="button" className={styles.main} onClick={() => jumpTo(first, 'message')}>
                  <Heading isNew={false} text={first.label} at={first.at} />
                </button>
                {note && <div className={styles.note} role="status">{note}</div>}
              </div>
              {parts.map((row) => rowOf(row, true))}
            </div>
          );
        })}
        {messages.length > shownMessages && (
          <button type="button" className={styles.more} onClick={() => setPage({ filter, messages: shownMessages + PAGE_MESSAGES })}>
            Show older questions
          </button>
        )}
      </div>
    </div>
  );
}

function Heading({ isNew, text, at }: { isNew: boolean; text: string; at: string | null }) {
  return (
    <span className={styles.line}>
      {isNew && <span className={styles.square} title="New"><span className="sr-only">New. </span></span>}
      <span className={styles.question} title={text}>{text}</span>
      {at !== null && <time className={styles.time} dateTime={at}>{formatTimestamp(at)}</time>}
    </span>
  );
}

function Row({ row, isBelowMessage, target, noteOf, jumpTo, onDone }: {
  row: QuestionRow;
  isBelowMessage: boolean;
  target: QuestionTarget;
  noteOf: (row: QuestionRow, target: QuestionTarget) => string | null;
  jumpTo: ConversationQuestionsValue['jumpTo'];
  onDone: ConversationQuestionsValue['markDone'];
}) {
  const { part, label, at, answer, promise, later, waits, doubt, asks } = row;
  const isNew = isNewQuestion(row);
  const note = noteOf(row, target) ?? noteOf(row, 'later') ?? noteOf(row, 'waits');
  return (
    <div className={styles.row} data-new={isNew ? 'true' : undefined} data-part={isBelowMessage ? 'true' : undefined} data-testid="question-row">
      <button type="button" className={styles.main} onClick={() => jumpTo(row, target)}>
        <Heading isNew={isNew} text={part?.heading ?? label} at={isBelowMessage ? null : at} />
        {!asks && <span className={styles.answer}>{answer ? answer.sentence : 'No answer yet'}</span>}
        {promise && promise !== answer?.sentence && <span className={styles.answer}>{promise}</span>}
        {doubt && <span className={styles.note}>{DOUBTS[doubt]}</span>}
      </button>
      {later && (
        <button type="button" className={styles.later} onClick={() => jumpTo(row, 'later')}>
          Probably answered at {formatTimestamp(later.at)}
        </button>
      )}
      {waits && (
        <div className={styles.waitsLine}>
          <button type="button" className={styles.waits} onClick={() => jumpTo(row, 'waits')}>Waits for you: {waits.question}</button>
          {onDone && (
            <button
              type="button"
              className={styles.done}
              aria-label={`Done: ${waits.question}`}
              title="I answered this, or it needs no answer"
              onClick={() => onDone(waits.messageId)}
            >
              Done
            </button>
          )}
        </div>
      )}
      {note && <div className={styles.note} role="status">{note}</div>}
    </div>
  );
}
