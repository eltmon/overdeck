/** PAN-8168: the place of the drawer while its code loads. It does not slide in: the drawer that takes its place does. */
import { useDashboardStore } from '../../lib/store';
import { OpeningIssue } from '../issue-link/OpeningIssue';
import { DRAWER_PANEL_CLASS, DRAWER_SCRIM_CLASS } from './drawerFrame';

export function IssueDrawerOpening() {
  const issueId = useDashboardStore((state) => state.drawer.issueId);
  const closeIssue = useDashboardStore((state) => state.closeIssue);
  if (!issueId) return null;
  return (
    <div data-testid="issue-drawer-opening-scrim" className={DRAWER_SCRIM_CLASS} onClick={closeIssue}>
      <aside data-testid="issue-drawer-opening" className={DRAWER_PANEL_CLASS} onClick={(event) => event.stopPropagation()}>
        <OpeningIssue issueId={issueId} />
      </aside>
    </div>
  );
}
