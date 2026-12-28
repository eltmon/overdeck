/** What "My questions" draws over the messages (PAN-7670): the list and the lines at the top. */
import { useEffect, type RefObject } from 'react';
import type { VisibleRangeStore } from '../messageBars/visibleRange';
import { AnswerLine } from './AnswerLine';
import { AwayLine } from './AwayLine';
import { useConversationQuestions, type ConversationQuestionsValue } from './ConversationQuestions';
import { QuestionsList } from './QuestionsList';
import { revealHeading } from './revealHeading';
import { useSeenAnswers } from './useSeenAnswers';
import styles from './questions.module.css';

interface QuestionsLayerProps {
  scrollRef: RefObject<HTMLElement | null>;
  /** Stops a reveal that still runs. The timeline calls it when it goes somewhere else. */
  revealCancelRef: RefObject<(() => void) | null>;
  visibleRange: VisibleRangeStore;
}

export function QuestionsLayer(props: QuestionsLayerProps) {
  const questions = useConversationQuestions();
  // Also without a question: the line about an absence must know when the conversation came into view.
  return questions && <Layer {...props} questions={questions} />;
}

function Layer({ scrollRef, revealCancelRef, visibleRange, questions }: QuestionsLayerProps & { questions: ConversationQuestionsValue }) {
  const { conversationName, rows, isReady, markSeen, jump } = questions;
  useSeenAnswers({ conversationName, rows, isReady, visibleRange, markSeen });
  const landed = jump?.state === 'found' ? jump : null;
  const nonce = landed?.request.nonce;
  const messageId = landed?.request.messageId;
  const heading = landed?.heading;
  useEffect(() => {
    if (nonce === undefined || messageId === undefined || !scrollRef.current) return;
    const stop = revealHeading(scrollRef.current, messageId, heading);
    revealCancelRef.current = stop;
    return stop;
  }, [nonce, messageId, heading, scrollRef, revealCancelRef]);

  return (
    <div className={styles.layer}>
      {landed && landed.answerTo !== null && (
        <AnswerLine key={nonce} question={landed.answerTo} answerKey={landed.request.key} visibleRange={visibleRange} onClose={questions.endJump} />
      )}
      <AwayLine key={conversationName} questions={questions} />
      {questions.isOpen && <QuestionsList questions={questions} />}
    </div>
  );
}
