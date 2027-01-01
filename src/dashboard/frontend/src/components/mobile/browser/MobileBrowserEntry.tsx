/**
 * The phone browser's entry points beside the work (PAN-6051 D-4): the owner's tabs,
 * which the "⋯" sheet of a conversation and the issue sheet count. Each reads the owner's tabs through the
 * same query key the tab list uses, so opening or closing a tab refreshes them.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';

import { mobileBrowserPath, navigateMobilePath } from '../mobileNavigation';
import { listPhoneTabs, phoneTabsQueryKey } from './mobileBrowserApi';

/** The owner's tabs (hidden ones excluded), refreshed every 30 s. */
export function useOwnerTabs(owner: BrowserTabOwner) {
  return useQuery({
    queryKey: phoneTabsQueryKey(owner),
    queryFn: () => listPhoneTabs(owner),
    retry: false,
    refetchInterval: (state) => (state.state.status === 'error' ? false : 30_000),
  });
}

/** Opens `/m/browser` filtered to one owner. */
export const openOwnerTabs = (owner: BrowserTabOwner) => navigateMobilePath(mobileBrowserPath(null, owner));
