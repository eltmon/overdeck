import { goToIssueAddress, openIssueFromClick } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { useIssueProject } from '../issue-view/useIssueProject';
import { useOpenFullPage } from './useOpenFullPage';

/**
 * Opens the tab "Folder" of an issue (PAN-8030): on its full page, or in the drawer when the issue has no project.
 * While the project is not known (PAN-8079), the address of the issue keeps the request: it waits for the project,
 * also when the caller of this opener is gone by then.
 */
export function useOpenIssueFolder(issueId: string | null): () => void {
  const openFullPage = useOpenFullPage(issueId);
  const { state } = useIssueProject(issueId);
  return () => {
    if (!issueId) return;
    if (!openFullPage && state !== 'reading' && state !== 'failed') {
      openIssueFromClick(issueId, { tab: 'folder' });
      return;
    }
    const { drawer, closeIssue } = useDashboardStore.getState();
    // Close first: the deck notes the address that it leaves, which must be the page's own.
    if (drawer.issueId) closeIssue();
    if (openFullPage) openFullPage({ tab: 'folder' });
    else goToIssueAddress(issueId, { tab: 'folder' });
  };
}
