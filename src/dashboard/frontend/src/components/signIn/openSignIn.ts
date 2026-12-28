/**
 * Where a sign-in in Overdeck's browser opens (PAN-7797): the phone's own full-screen route below `/m`, and otherwise the
 * window over the current page that `AgentRequestDialogHost` renders.
 */
import { openAgentRequestDialog } from '../../lib/agentRequestDialogStore';
import { mobileSignInPath, navigateMobilePath } from '../mobile/mobileNavigation';

export function openSignIn(groupId: string): void {
  if (/^\/m(\/|$)/.test(window.location.pathname)) navigateMobilePath(mobileSignInPath(groupId));
  else openAgentRequestDialog(groupId);
}
