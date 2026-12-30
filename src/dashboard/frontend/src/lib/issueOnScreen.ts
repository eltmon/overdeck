/** Whether this window shows the issue already, so that a link to it in a text would lead nowhere (PAN-8072). */
import { getCockpitRouteFromPath } from './cockpitRoute';
import { issueOfAddress } from './openIssue';
import { useDashboardStore } from './store';

/** An open drawer counts and not the page behind it; else the full page or the Simple page does. */
export function isIssueOnScreen(issueId: string): boolean {
  const shown = useDashboardStore.getState().drawer.issueId
    ?? getCockpitRouteFromPath()?.issue
    ?? issueOfAddress(window.location.pathname)?.issueId;
  return shown?.toUpperCase() === issueId.toUpperCase();
}
