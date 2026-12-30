import { openIssueFromClick } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { useOpenFullPage } from './useOpenFullPage';

/** Opens the tab "Folder" of an issue (PAN-8030): on its full page, or in the drawer when the issue has no project. */
export function useOpenIssueFolder(issueId: string | null): () => void {
  const openFullPage = useOpenFullPage(issueId);
  return () => {
    if (!issueId) return;
    if (!openFullPage) {
      openIssueFromClick(issueId, { tab: 'folder' });
      return;
    }
    const { drawer, closeIssue } = useDashboardStore.getState();
    // Close first: the deck notes the address that it leaves, which must be the page's own.
    if (drawer.issueId) closeIssue();
    openFullPage({ tab: 'folder' });
  };
}
