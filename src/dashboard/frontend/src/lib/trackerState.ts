/** What the tracker of an issue says of it, for the word, the group and the order of an issue (PAN-8035). */
import { STATUS_LABELS, type CanonicalState, type DerivedIssueState, type Issue } from '../types';

/** What the tracker says, or the person who moved the card, or the children of a Rally feature. */
export function trackerState(issue: Issue): CanonicalState {
  if (issue.targetCanonicalState) return issue.targetCanonicalState;
  const own = STATUS_LABELS[issue.status];
  if (issue.shadowStatus) return issue.shadowStatus === 'closed' ? 'done' : own ?? 'backlog';
  if (issue.derivedStatus === 'closed') return 'done';
  if (issue.derivedStatus === 'in_progress') return 'in_progress';
  return own ?? 'backlog';
}

/** Whether the tracker says that somebody builds or reviews the issue. */
export function trackerProgress(issue: Issue | undefined): 'in_progress' | 'in_review' | null {
  const state = issue && trackerState(issue);
  return state === 'in_progress' || state === 'in_review' ? state : null;
}

/** The same for an issue on which Overdeck has done nothing and has no agent, so somebody else works on it. */
export function progressElsewhere(derived: DerivedIssueState | undefined, issue: Issue | undefined): 'in_progress' | 'in_review' | null {
  if (derived && (derived.state !== 'backlog' || derived.plan === 'planning' || derived.agentLive)) return null;
  return trackerProgress(issue);
}
