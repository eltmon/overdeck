/**
 * The door: every click on an issue opens it here (PAN-8027).
 *
 * In the main dashboard the issue drawer opens over the current page; no `popstate` is sent, so the page stays as it
 * is. The phone pages open their own sheet. Another window without the drawer (a pop-out, a pane window) goes to the address of the issue; a
 * pane window forwards that address to the main window (`paneWindows/pathForwarder.ts`).
 */
import { phoneIssueSheetPath } from '@overdeck/contracts';

import { pushPhonePath } from '../components/mobile/phoneHistory';
import { isPhonePage } from './phonePage';
import { useDashboardStore } from './store';

export interface IssueTarget {
  tab?: string;
  agentId?: string;
  /** The issue's page on its tracker, for an issue that the dashboard does not know. */
  trackerUrl?: string;
}

let hosts = 0;

/** The main layout, the only place that mounts `<IssueDrawer />`, registers itself. */
export function registerDrawerHost(): () => void {
  hosts += 1;
  let registered = true;
  return () => {
    if (registered) hosts -= 1;
    registered = false;
  };
}

/** The address of an issue: a page load of it opens the full page. `issueOfAddress` reads it back. */
export function issueAddress(issueId: string, { tab, agentId }: Pick<IssueTarget, 'tab' | 'agentId'> = {}): string {
  const params = new URLSearchParams({ ...(tab ? { tab } : {}), ...(agentId ? { agent: agentId } : {}) }).toString();
  return `/issues/${encodeURIComponent(issueId)}${params ? `?${params}` : ''}`;
}

/** The issue, tab and agent that `/issues/<ID>?tab=&agent=` names; null for any other path. */
export function issueOfAddress(path: string): { issueId: string; tab?: string; agentId?: string } | null {
  const url = new URL(path, window.location.origin);
  const raw = url.origin === window.location.origin ? /^\/issues\/([^/]+)$/.exec(url.pathname)?.[1] : undefined;
  if (!raw) return null;
  let issueId = raw;
  try { issueId = decodeURIComponent(raw); } catch { /* keep the text of the address */ }
  const tab = url.searchParams.get('tab');
  const agentId = url.searchParams.get('agent');
  return { issueId, ...(tab ? { tab } : {}), ...(agentId ? { agentId } : {}) };
}

/** Opens the drawer when this window has one and `path` is the address of an issue; else false. */
export function openIssueAddress(path: string): boolean {
  const target = hosts > 0 ? issueOfAddress(path) : null;
  if (!target) return false;
  openIssueFromClick(target.issueId, target);
  return true;
}

export function openIssueFromClick(issueId: string, { tab, agentId, trackerUrl }: IssueTarget = {}): void {
  if (hosts > 0) {
    useDashboardStore.getState().openIssue(issueId, tab, trackerUrl, agentId);
    return;
  }
  goToIssueAddress(issueId, { tab, agentId });
}

/** Goes to the address of an issue in this window too: it opens the full page once the project is known (PAN-8079). */
export function goToIssueAddress(issueId: string, { tab, agentId }: Pick<IssueTarget, 'tab' | 'agentId'> = {}): void {
  // The phone shell knows no `/issues/<ID>`; it has a sheet for the issue (PAN-8200).
  if (isPhonePage()) return pushPhonePath(phoneIssueSheetPath(issueId));
  const path = issueAddress(issueId, { tab, agentId });
  if (window.location.pathname + window.location.search !== path) window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** A click that a link may answer itself: no modifier key and no other button, which open a new tab. */
export function isPlainClick(event: { defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
