/**
 * The label in an unfolded row of the left list (PAN-7616). The row's own line
 * says the state, so the label is there for what that line does not say: a start
 * that failed, commits without an agent, or, when the line starts with "Needs
 * you", the state itself, in the same words.
 */
import { useIssueTimes } from '../../issue-times/useIssueTimes';
import type { IssueStanding } from '../issueStanding';
import styles from '../styles/command-deck.module.css';
import type { FeatureStateBadge } from './featureStateBadge';

const NOT_IN_THE_LINE: ReadonlySet<string> = new Set(['work-not-started', 'work-start-held', 'work-start-retrying', 'unmerged-commits']);

export function FeatureStateLabel({ issueId, badge, standing, needsYou }: { issueId: string; badge: FeatureStateBadge; standing: IssueStanding | null; needsYou: boolean }) {
  const { words } = useIssueTimes(issueId, standing);
  const ownFact = NOT_IN_THE_LINE.has(badge.key);
  if (!ownFact && !needsYou) return null;
  return (
    <span
      className={`${styles.featureStateBadge} ${styles[`featureStateBadge_${badge.tone}` as keyof typeof styles]} max-w-full`}
      data-testid="feature-state"
      data-state={badge.key}
      title={ownFact ? badge.title : words.title ?? words.text}
    >
      <span className="truncate">{ownFact ? badge.label : words.text}</span>
    </span>
  );
}
