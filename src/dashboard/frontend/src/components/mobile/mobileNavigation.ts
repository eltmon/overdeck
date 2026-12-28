/**
 * `/m` navigation the phone screens share (PAN-6051). Kept apart from `MobileApp.tsx` so the
 * screens it renders (conversations, the issue sheet, transcript links) can navigate without
 * importing the shell.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';

/** PAN-6051: `/m/browser`, a tab's viewer or one owner's list. */
export function mobileBrowserPath(tabId: string | null, owner: BrowserTabOwner | null = null): string {
  const params = new URLSearchParams();
  if (tabId) params.set('tab', tabId);
  else if (owner?.kind === 'conversation') params.set('conversation', owner.name);
  else if (owner?.kind === 'issue') params.set('issue', owner.issueId);
  const search = params.toString();
  return `/m/browser${search ? `?${search}` : ''}`;
}

/** PAN-7797: `/m/browser?signIn=<group id>`, the sign-in pages of one "Needs you" entry, full screen. */
export function mobileSignInPath(groupId: string): string {
  return `/m/browser?${new URLSearchParams({ signIn: groupId }).toString()}`;
}

/** PAN-6709: what a phone timelapse shows: a project's default branch or a workspace registry row's head. */
export type MobileTimelapseTarget = { kind: 'project'; projectKey: string } | { kind: 'workspace'; workspaceId: string };

/** PAN-6709 D2: `/m/timelapse`, the project list or one target's timelapse. */
export function mobileTimelapsePath(target: MobileTimelapseTarget | null, issueId: string | null = null): string {
  const params = new URLSearchParams();
  if (target?.kind === 'workspace') params.set('workspace', target.workspaceId);
  else if (target?.kind === 'project') params.set('project', target.projectKey);
  if (target && issueId) params.set('issue', issueId);
  const search = params.toString();
  return `/m/timelapse${search ? `?${search}` : ''}`;
}

/** Goes to a `/m` path from outside the shell's own callbacks (the conversation and issue entry points). */
export function navigateMobilePath(path: string): void {
  if (`${window.location.pathname}${window.location.search}` !== path) window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
