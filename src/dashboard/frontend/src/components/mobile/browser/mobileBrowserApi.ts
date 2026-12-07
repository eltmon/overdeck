/**
 * The phone browser's reads and writes (PAN-6051 WI-5): thin wrappers over `lib/browserTabsApi.ts`,
 * which the phone shares with the desktop. In the phone app every call rides the secure channel
 * (the shim routes `/api/`); the server admits a paired phone to these routes by kind (D-1).
 */
import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts';

import { loadBrowserDevServerListing, type BrowserDevServer } from '../../../lib/browserDevServers';
import { BrowserTabsApiError, listOwnerTabs } from '../../../lib/browserTabsApi';
import { parseUrl } from '../../../lib/parseUrl';

export { BrowserTabsApiError, closeBrowserTab, getBrowserTab, openBrowserTab } from '../../../lib/browserTabsApi';

/** Every owner's tabs, or one owner's; hidden tabs excluded. */
export async function listPhoneTabs(owner: BrowserTabOwner | null): Promise<readonly BrowserTabSnapshot[]> {
  if (owner !== null) return listOwnerTabs(owner);
  const response = await fetch('/api/browser/tabs', { credentials: 'include' });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new BrowserTabsApiError(response.status, typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {});
  }
  return (body as { tabs?: readonly BrowserTabSnapshot[] }).tabs ?? [];
}

/** The query key of a tab list, so a change elsewhere can refresh it. */
export const phoneTabsQueryKey = (owner: BrowserTabOwner | null) =>
  ['mobile-browser-tabs', owner === null ? 'all' : owner.kind === 'conversation' ? `c:${owner.name}` : owner.kind === 'issue' ? `i:${owner.issueId}` : `f:${owner.group ?? ''}`] as const;

/** The page's title, else its URL, else "New tab". */
export function tabTitle(tab: BrowserTabSnapshot): string {
  const status = tab.navStatus;
  if (status._tag === 'Idle') return 'New tab';
  return status.title.trim() || status.url;
}

/** The page's URL, or '' for a new tab. */
export function tabUrl(tab: BrowserTabSnapshot): string {
  return tab.navStatus._tag === 'Idle' ? '' : tab.navStatus.url;
}

/** The host the tab shows (`localhost:5173`), or '' for a new tab. */
export function tabHost(tab: BrowserTabSnapshot): string {
  const url = parseUrl(tabUrl(tab));
  return url?.host ?? '';
}

/** Who a tab belongs to, as the phone names it. */
export function ownerLabel(owner: BrowserTabOwner): string {
  if (owner.kind === 'conversation') return owner.name;
  if (owner.kind === 'issue') return owner.issueId;
  return owner.group ? `Floating · ${owner.group}` : 'Floating';
}

/**
 * The dev servers a new tab may open (D-9): an owner's (discovered rows and, for an issue, its
 * workspace's), or every server on the machine for a floating tab (`all=1`, which the server
 * answers for a phone as for the operator).
 */
export async function listPhoneDevServers(owner: BrowserTabOwner | null): Promise<readonly BrowserDevServer[]> {
  if (owner !== null && owner.kind !== 'floating') return (await loadBrowserDevServerListing(owner)).servers;
  const response = await fetch('/api/browser/dev-servers?all=1', { credentials: 'include' });
  if (!response.ok) return [];
  const body = (await response.json().catch(() => null)) as { servers?: unknown } | null;
  return Array.isArray(body?.servers) ? (body.servers as BrowserDevServer[]) : [];
}
