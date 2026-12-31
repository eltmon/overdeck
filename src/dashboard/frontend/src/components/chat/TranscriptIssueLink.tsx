import { useContext, type MouseEvent, type ReactNode } from 'react';
import { trackerIssueUrl } from '../../lib/issueLinks';
import { isIssueOnScreen } from '../../lib/issueOnScreen';
import { isPlainClick, openIssueFromClick } from '../../lib/openIssue';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore } from '../../lib/store';
import { IssueDrawerAvailableContext } from '../drawer/issueDrawerAvailableContext';

/**
 * PAN-8027: a link to `/issues/<ID>`. A plain click opens the drawer; any other click, and a window without one, a new
 * tab. A plain click on the issue that is on the screen opens its tracker page (PAN-8072), unless the link names a tab.
 */
export function IssueNumberLink({ href, issueId, tab, agentId, className, children }: {
  href: string;
  issueId: string;
  tab?: string;
  agentId?: string;
  className?: string;
  children: ReactNode;
}) {
  const drawerAvailable = useContext(IssueDrawerAvailableContext);
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!drawerAvailable || !isPlainClick(event)) return;
    event.preventDefault();
    const tracker = !tab && !agentId && isIssueOnScreen(issueId)
      ? trackerIssueUrl(issueId, issueByIdentifier(useDashboardStore.getState().issuesRaw, issueId)?.url)
      : null;
    if (tracker) window.open(tracker, '_blank', 'noopener,noreferrer');
    else openIssueFromClick(issueId, { tab, agentId });
  };
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className} data-issue-id={issueId} onClick={onClick}>
      {children}
    </a>
  );
}
