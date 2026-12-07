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

/** Goes to a `/m` path from outside the shell's own callbacks (the conversation and issue entry points). */
export function navigateMobilePath(path: string): void {
  if (`${window.location.pathname}${window.location.search}` !== path) window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
