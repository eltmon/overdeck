import { useIssueActions } from '../IssueActionMenu/useIssueActions';
import { FeedButton } from './FeedRow';

/**
 * Starts the issue's work agent through the shared issue actions, so refusals, recovery dialogs and
 * errors read as they do everywhere else. Hidden while the issue cannot start: Open issue stays.
 */
export function RetryStartButton({ issueId, role }: { issueId: string; role?: 'menuitem' }) {
  const start = useIssueActions(issueId).all.find((view) => view.action.key === 'startAgent');
  if (!start || (!start.enabled && !start.blockedOffline)) return null;
  return (
    <FeedButton role={role} disabled={!start.enabled || start.isPending} title={start.disabledReason} onClick={start.invoke}>
      {start.isPending ? 'Starting…' : 'Retry start'}
    </FeedButton>
  );
}
