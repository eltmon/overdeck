/** Opens and closes "My questions", and says how many answers are new and how many questions wait (PAN-7670). */
import { questionCountsText, useConversationQuestions } from './ConversationQuestions';
import commandDeck from '../../CommandDeck/styles/command-deck.module.css';
import styles from './questions.module.css';

export function QuestionsButton() {
  const questions = useConversationQuestions();
  if (!questions || questions.rows.length === 0) return null;
  const { counts: { fresh }, isOpen, open, close, buttonRef } = questions;
  const counts = questionCountsText(questions.counts);
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`${commandDeck.conversationAboutToggle} ${commandDeck.conversationQuestionsButton}`}
      aria-expanded={isOpen}
      aria-haspopup="dialog"
      title="What you asked in this conversation, and the answers"
      onClick={() => (isOpen ? close() : open('all'))}
    >
      {counts && <span className={styles.square} data-waits={fresh === 0 ? 'true' : undefined} aria-hidden="true" />}
      <span>My questions</span>
      {counts && <span className={styles.counts}>{counts}</span>}
    </button>
  );
}
