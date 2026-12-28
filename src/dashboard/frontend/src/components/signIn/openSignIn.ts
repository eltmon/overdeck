/**
 * Where a sign-in opens (PAN-7797): the phone's own full-screen route below `/m`, and otherwise the
 * window over the current page that `AgentRequestDialogHost` renders.
 */
import type { NeedsYouSignInGroup } from '@overdeck/contracts';

import { openAgentRequestDialog } from '../../lib/agentRequestDialogStore';
import { mobileSignInPath, navigateMobilePath } from '../mobile/mobileNavigation';

export function openSignIn(groupId: string): void {
  if (/^\/m(\/|$)/.test(window.location.pathname)) navigateMobilePath(mobileSignInPath(groupId));
  else openAgentRequestDialog(groupId);
}

export function openSignInLabel(group: NeedsYouSignInGroup): string {
  return group.signIns.length > 1 ? 'Open the sign-in pages' : 'Open the sign-in page';
}
