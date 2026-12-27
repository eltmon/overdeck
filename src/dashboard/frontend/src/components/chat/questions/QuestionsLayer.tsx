/** What "My questions" draws over the messages (PAN-7670): the list and the line after a jump. */
import { useEffect, type RefObject } from 'react';
import type { VisibleRangeStore } from '../messageBars/visibleRange';
import { AnswerLine } from './AnswerLine';
import { useConversationQuestions } from './ConversationQuestions';
import { QuestionsList } from './QuestionsList';
import { revealHeading } from './revealHeading';
import styles from './questions.module.css';

export function QuestionsLayer({ scrollRef, visibleRange }: {
  scrollRef: RefObject<HTMLElement | null>;
  visibleRange: VisibleRangeStore;
}) {
  const questions = useConversationQuestions();
  const jump = questions?.jump ?? null;
  const landed = jump?.state === 'found' ? jump : null;
  const nonce = landed?.request.nonce;
  const messageId = landed?.request.messageId;
  const heading = landed?.heading;
  useEffect(() => {
    if (nonce === undefined || messageId === undefined || !scrollRef.current) return;
    return revealHeading(scrollRef.current, messageId, heading);
  }, [nonce, messageId, heading, scrollRef]);

  if (!questions) return null;
  return (
    <div className={styles.layer}>
      {landed && landed.answerTo !== null && (
        <AnswerLine key={nonce} question={landed.answerTo} answerKey={landed.request.key} visibleRange={visibleRange} onClose={questions.endJump} />
      )}
      {questions.isOpen && <QuestionsList questions={questions} />}
    </div>
  );
}
