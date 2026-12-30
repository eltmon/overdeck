import { openIssueFromClick } from '../../lib/openIssue';

/**
 * PAN-8031: full screen covers only the `.god-view` element, and the drawer is
 * mounted outside of it, so full screen ends first. The drawer opens also when
 * the browser refuses that.
 */
export async function openIssueFromGodView(issueId: string): Promise<void> {
  if (document.fullscreenElement) {
    try {
      await document.exitFullscreen();
    } catch { /* The drawer is then behind God View until the operator leaves full screen. */ }
  }
  openIssueFromClick(issueId);
}
