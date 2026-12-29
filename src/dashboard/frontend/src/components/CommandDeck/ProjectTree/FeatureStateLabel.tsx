/**
 * The label in an unfolded row of the left list (PAN-7616). The row's own line
 * says the state, so the label is there for what that line does not say: a start
 * that failed, or commits without an agent.
 */
import styles from '../styles/command-deck.module.css';
import type { FeatureStateBadge } from './featureStateBadge';

const NOT_IN_THE_LINE: ReadonlySet<string> = new Set(['work-not-started', 'work-start-held', 'work-start-retrying', 'unmerged-commits']);

export function FeatureStateLabel({ badge }: { badge: FeatureStateBadge }) {
  if (!NOT_IN_THE_LINE.has(badge.key)) return null;
  return (
    <span
      className={`${styles.featureStateBadge} ${styles[`featureStateBadge_${badge.tone}` as keyof typeof styles]} max-w-full`}
      data-testid="feature-state"
      data-state={badge.key}
      title={badge.title}
    >
      <span className="truncate">{badge.label}</span>
    </span>
  );
}
