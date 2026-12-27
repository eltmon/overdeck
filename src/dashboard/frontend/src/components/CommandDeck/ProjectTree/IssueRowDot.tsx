/**
 * IssueRowDot — the one dot of an issue row (PAN-7480 WI-4): amber when a person
 * is needed, blue exactly when one of its agents works, green when it is merged
 * with nothing left to do, else a hollow ring. The row's second line says it in
 * words, so the dot is hidden from screen readers. A component of its own, so
 * that a changed fact renders the dot and not the row.
 */
import { useIssueListFacts, type IssueListFacts, type IssueListRow } from '../../../lib/issueListFacts';
import styles from './issueRow.module.css';

type DotState = 'needs-you' | 'working' | 'done' | 'rest';

const DOT_CLASS: Record<DotState, string> = {
  'needs-you': 'bg-state-needs-you',
  working: 'bg-activity',
  done: 'bg-success',
  rest: styles.ring!,
};

export function issueDotState({ group, needsYou, working }: IssueListFacts): DotState {
  if (needsYou) return 'needs-you';
  if (working) return 'working';
  return group === 'merged' ? 'done' : 'rest';
}

export function IssueRowDot({ feature }: { feature: IssueListRow }) {
  const [facts] = useIssueListFacts([feature]);
  const state = issueDotState(facts!);
  return <span aria-hidden data-testid="issue-row-dot" data-dot={state} className={`${styles.dot} ${DOT_CLASS[state]}`} />;
}
