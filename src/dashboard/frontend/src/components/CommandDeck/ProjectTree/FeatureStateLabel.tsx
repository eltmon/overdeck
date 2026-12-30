/**
 * The label in an unfolded row of the left list (PAN-7616). The row's own line
 * says the state, so the label is there for what that line does not say: a start
 * that failed, or commits without an agent (`issueStateNote`).
 */
import type { IssueStateNote } from '../../../lib/issueStateWords';
import styles from '../styles/command-deck.module.css';

export function FeatureStateLabel({ note }: { note: IssueStateNote }) {
  const tone = note.key === 'work-not-started' ? styles.featureStateBadge_human : note.key === 'unmerged-commits' ? styles.featureStateBadge_rest : styles.featureStateBadge_machine;
  return (
    <span className={`${styles.featureStateBadge} ${tone} max-w-full`} data-testid="feature-state" data-state={note.key} title={note.title}>
      <span className="truncate">{note.text}</span>
    </span>
  );
}
