import { useContext, type ComponentProps, type MouseEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { parseTrackerIssueUrl } from '@overdeck/contracts';
import { ISSUE_HOMES_QUERY_KEY, issueOfTrackerUrl, type IssueHomes } from '../../lib/issueHomes';
import { isPlainClick, openIssueFromClick } from '../../lib/openIssue';
import type { RegisteredProject } from '../../lib/registeredProjects';
import { useDashboardStore } from '../../lib/store';
import { IssueDrawerAvailableContext } from '../drawer/issueDrawerAvailableContext';

/**
 * PAN-8088: a link to the tracker page of an issue. A plain click on the page of an issue of an own
 * project opens its drawer over the page; a modified or middle click opens the address. Every other
 * address, and every window without the drawer, gets a plain new-tab link with the caller's `onClick`.
 *
 * The click reads the query cache and mounts no query, so no link waits for the network: the main
 * layout holds the registered projects and the issue homes. Before they are there the address opens.
 */
export type TrackerIssueLinkProps = ComponentProps<'a'> & { href: string };

export function TrackerIssueLink(props: TrackerIssueLinkProps) {
  const drawerAvailable = useContext(IssueDrawerAvailableContext);
  // The part with the query client is its own component: many places render their texts without a provider.
  return drawerAvailable && parseTrackerIssueUrl(props.href)
    ? <DrawerIssueLink {...props} />
    : <a target="_blank" rel="noopener noreferrer" {...props} />;
}

function DrawerIssueLink({ onClick, ...props }: TrackerIssueLinkProps) {
  const queryClient = useQueryClient();
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    const issueId = issueOfTrackerUrl(
      props.href,
      queryClient.getQueryData<RegisteredProject[]>(['registered-projects']),
      queryClient.getQueryData<IssueHomes>(ISSUE_HOMES_QUERY_KEY),
    );
    if (!issueId) {
      onClick?.(event);
      return;
    }
    // A row or a card around the link has its own click.
    event.stopPropagation();
    // A link to the issue the drawer already shows opens the address: opening it again would change the tab.
    if (!isPlainClick(event) || useDashboardStore.getState().drawer.issueId === issueId) return;
    event.preventDefault();
    openIssueFromClick(issueId, { trackerUrl: props.href });
  };
  return <a target="_blank" rel="noopener noreferrer" {...props} onClick={handleClick} />;
}
