/**
 * PAN-6239 FR-1: the Skills header button. It shows how many skills are on for
 * one conversation or issue agent and opens the Skills panel. It fetches only
 * for the session whose header renders it (NFR-4); rows never mount it.
 * An agent with no state answers 404, so the button renders nothing.
 */
import { Sparkles } from 'lucide-react';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { SessionSkillsError, useSessionSkills, useSkillsPanelStore, type SkillsTarget } from './sessionSkills';

export function SkillsButton({ target }: { target: SkillsTarget }) {
  const { data, error } = useSessionSkills(target);
  if (error instanceof SessionSkillsError && error.status === 404) return null;
  const count = data?.effective.count;
  return (
    <button
      type="button"
      className={styles.conversationAboutToggle}
      onClick={() => useSkillsPanelStore.getState().open(target)}
      title="Skills: see which are on, who can run them, and change them"
      aria-label={count === undefined ? 'Skills' : `Skills: ${count} on`}
    >
      <Sparkles size={14} />
      <span>{count === undefined ? 'Skills' : `Skills ${count}`}</span>
    </button>
  );
}
