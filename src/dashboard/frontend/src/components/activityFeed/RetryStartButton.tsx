import type { ReactNode } from 'react';
import { useIssueActions } from '../IssueActionMenu/useIssueActions';
import { FeedButton } from './FeedRow';

/**
 * Starts the issue's work agent through the shared issue actions, so refusals, recovery dialogs and
 * errors read as they do everywhere else. `fallback` stands there while the issue cannot start.
 */
export function RetryStartButton({ issueId, fallback = null }: { issueId: string; fallback?: ReactNode }) {
  const start = useIssueActions(issueId).all.find((view) => view.action.key === 'startAgent');
  if (!start || (!start.enabled && !start.blockedOffline)) return <>{fallback}</>;
  return (
    <FeedButton disabled={!start.enabled || start.isPending} title={start.disabledReason} onClick={start.invoke}>
      {start.isPending ? 'Starting…' : 'Retry start'}
    </FeedButton>
  );
}
