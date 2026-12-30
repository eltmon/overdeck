import { useContext, type MouseEvent, type ReactNode } from 'react';
import { isPlainClick, openIssueFromClick } from '../../lib/openIssue';
import { IssueDrawerAvailableContext } from '../drawer/issueDrawerAvailableContext';

/** PAN-8027: a link to `/issues/<ID>`. A plain click opens the drawer; any other click, and a window without one, a new tab. */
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
    openIssueFromClick(issueId, { tab, agentId });
  };
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className} data-issue-id={issueId} onClick={onClick}>
      {children}
    </a>
  );
}
