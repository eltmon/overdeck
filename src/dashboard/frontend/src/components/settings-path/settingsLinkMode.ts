import { BRANCH_REVIEW_PATHNAME, isSettingsPlaceId, type SettingsPlaceId } from '@overdeck/contracts';

import { isNativeShell } from '../../lib/nativeShell';
import { sharedRouteCode } from '../chat/sharing/joinApi';

/**
 * How a settings path behaves on this page (PAN-7826):
 * - `app`: a plain click opens the place in this window;
 * - `tab`: this window shows only a conversation, terminal or diff, so the place opens in a new tab;
 * - `phone`: the phone has no settings page of the computer;
 * - `none`: a guest of a shared session and a teammate on `/team` have no access to these settings.
 */
export type SettingsLinkMode = 'app' | 'tab' | 'phone' | 'none';

/** Read from the address, not from a provider: the dialog hosts of main.tsx are outside App. */
export function settingsLinkMode(location: Pick<Location, 'pathname' | 'search' | 'hash'> = window.location): SettingsLinkMode {
  const { pathname, search, hash } = location;
  if (sharedRouteCode(hash) || /^\/team\/?$/.test(pathname)) return 'none';
  if (isNativeShell() || pathname === '/m' || pathname.startsWith('/m/')) return 'phone';
  const standalone = pathname.startsWith('/popout/') || pathname.startsWith('/terminal/')
    || pathname === BRANCH_REVIEW_PATHNAME || new URLSearchParams(search).has('terminal');
  return standalone ? 'tab' : 'app';
}

/** The place a link to this dashboard's settings names; `null` when the link goes anywhere else. */
export function settingsPlaceFromHref(href: string | undefined): { id: SettingsPlaceId | null } | null {
  if (!href?.includes('/settings')) return null;
  let url: URL;
  try {
    url = new URL(href, window.location.origin);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin || url.pathname !== '/settings' || url.search) return null;
  const id = url.hash.slice(1);
  if (id === '') return { id: null };
  return isSettingsPlaceId(id) ? { id } : null;
}
