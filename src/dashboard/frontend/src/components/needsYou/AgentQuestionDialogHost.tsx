/** PAN-7201: the question a Needs-you list without room for a card opens (the top bar's menu, the Loop). Mounted once in main.tsx. */
import { useAgentQuestionDialogStore } from '../../lib/agentQuestionDialogStore';
import { useAgentQuestionFeed } from '../../lib/agentQuestions';
import { Modal } from '../shared/Modal';
import { AgentQuestionAnswer } from './AgentQuestionCard';

export function AgentQuestionDialogHost() {
  const questionId = useAgentQuestionDialogStore((s) => s.questionId);
  const close = useAgentQuestionDialogStore((s) => s.close);
  const { questions } = useAgentQuestionFeed({ poll: questionId !== null });
  const question = questions.find((q) => q.id === questionId);
  if (!question) return null;
  return (
    <Modal title={question.title} description={question.askerLabel} onClose={close}>
      <AgentQuestionAnswer key={question.id} question={question} />
    </Modal>
  );
}
