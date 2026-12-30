/** "While you were away: …" at the top of the timeline, when the operator comes back to older news (PAN-7670). */
import { useEffect, useState } from 'react';
import { isNewQuestion } from '@overdeck/contracts';
import { useViewedConversations } from '../../../lib/conversationReadReports';
import type { ConversationQuestionsValue } from './ConversationQuestions';
import { newAnswersOf } from './useSeenAnswers';
import styles from './questions.module.css';

/** Answers take a few minutes, so a shorter time is waiting, not an absence. */
const AWAY_MS = 10 * 60_000;

/** The answers the operator was told about and acted on. They bring no second line when the window gets the focus again. */
const told = new Map<string, Set<string>>();

interface Line {
  fresh: number;
  waiting: number;
  /** The rows that were new at that moment. */
  rowIds: ReadonlySet<string>;
  answerIds: readonly string[];
  /** The jump that was there already. A later one replaces the line. */
  jumpNonce: number | undefined;
  isOver: boolean;
}

/** One visit. It is its own object so that the React Compiler, which caches `lineAt` by its arguments and
    cannot see `told` change, computes each visit again, also when two have the same time. */
interface Visit { enteredAt: number }

function lineAt({ enteredAt }: Visit, { conversationName, rows, counts, jump }: ConversationQuestionsValue): Line | null {
  const answers = newAnswersOf(rows);
  const known = told.get(conversationName);
  if (!answers.some(({ messageId, at }) => enteredAt - Date.parse(at) >= AWAY_MS && !known?.has(messageId))) return null;
  return {
    fresh: counts.fresh,
    waiting: counts.waiting,
    rowIds: new Set(rows.filter(isNewQuestion).map((row) => row.id)),
    answerIds: answers.map((answer) => answer.messageId),
    jumpNonce: jump?.request.nonce,
    isOver: false,
  };
}

const textOf = ({ fresh, waiting }: Line): string => {
  const answers = `${fresh} new ${fresh === 1 ? 'answer' : 'answers'}`;
  const waits = waiting === 0 ? '' : `, and ${waiting} ${waiting === 1 ? 'question waits' : 'questions wait'} for you`;
  return `While you were away: ${answers}${waits}.`;
};

/** Give it the conversation as its key. */
export function AwayLine({ questions }: { questions: ConversationQuestionsValue }) {
  const { conversationName, isReady, jump, open } = questions;
  const isViewed = useViewedConversations((state) => Boolean(state.viewed[conversationName]));
  const [visit, setVisit] = useState<Visit | null>(null);
  const [line, setLine] = useState<Line | null>(null);

  useEffect(() => {
    if (!isViewed) return;
    // Coming back to the page also reads the questions again. That starts in the same moment, and the line waits for it.
    const timer = setTimeout(() => setVisit({ enteredAt: Date.now() }), 0);
    return () => clearTimeout(timer);
  }, [isViewed]);
  if (visit !== null && isReady) {
    setVisit(null);
    setLine(lineAt(visit, questions));
  }

  const jumpNonce = jump?.request.nonce;
  if (line && !line.isOver && jumpNonce !== undefined && jumpNonce !== line.jumpNonce) setLine({ ...line, isOver: true });
  useEffect(() => {
    if (line?.isOver) told.set(conversationName, new Set([...(told.get(conversationName) ?? []), ...line.answerIds]));
  }, [conversationName, line]);

  if (!line || line.isOver) return null;
  const hide = () => setLine({ ...line, isOver: true });
  return (
    <div className={`${styles.topLine} ${styles.awayLine}`} role="status">
      <span className={styles.awayText}>{textOf(line)}</span>
      <span className={styles.awayActions}>
        <button type="button" className={styles.showThem} onClick={() => { open('new', line.rowIds); hide(); }}>Show them</button>
        <button type="button" className={styles.dismiss} onClick={hide}>Dismiss</button>
      </span>
    </div>
  );
}
