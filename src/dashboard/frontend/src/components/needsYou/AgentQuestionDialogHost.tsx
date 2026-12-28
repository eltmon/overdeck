/** PAN-7201: the question a Needs-you list without room for a card opens (the top bar's menu, the Loop). Mounted once in main.tsx. */
import { useEffect } from 'react';

import { useAgentQuestionDialogStore } from '../../lib/agentQuestionDialogStore';
import { EMPTY_QUESTION_FEED, useAgentQuestionFeed } from '../../lib/agentQuestions';
import { Modal } from '../shared/Modal';
import { AgentQuestionAnswer } from './AgentQuestionCard';

export function AgentQuestionDialogHost() {
  const questionId = useAgentQuestionDialogStore((s) => s.questionId);
  const close = useAgentQuestionDialogStore((s) => s.close);
  const feed = useAgentQuestionFeed({ poll: questionId !== null });
  const question = feed.questions.find((q) => q.id === questionId);
  // Answered, resolved or dismissed: the question is gone, so the next one opened is a new choice.
  const gone = questionId !== null && feed !== EMPTY_QUESTION_FEED && !question;
  useEffect(() => {
    if (gone) close();
  }, [gone, close]);
  if (!question) return null;
  return (
    <Modal title={question.title} description={question.askerLabel} onClose={close}>
      <div className="py-4">
        <AgentQuestionAnswer key={question.id} question={question} inDialog />
      </div>
    </Modal>
  );
}
