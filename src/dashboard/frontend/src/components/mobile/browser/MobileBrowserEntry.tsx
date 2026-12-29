/**
 * The phone browser's entry points beside the work (PAN-6051 D-4): the conversation header's
 * Browser button and the tab counts the issue sheet shows. Each reads the owner's tabs through the
 * same query key the tab list uses, so opening or closing a tab refreshes them.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { Globe } from 'lucide-react';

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

/** D-4 (2): the conversation header's Browser button, with the conversation's tab count when it has any. */
export function ConversationBrowserButton({ name }: { name: string }) {
  const owner: BrowserTabOwner = { kind: 'conversation', name };
  const tabs = useOwnerTabs(owner);
  const count = tabs.data?.length ?? 0;
  return (
    <button
      type="button"
      aria-label={count > 0 ? `Browser, ${count} ${count === 1 ? 'tab' : 'tabs'}` : 'Browser'}
      onClick={() => openOwnerTabs(owner)}
      className="flex min-h-touch min-w-touch shrink-0 items-center justify-center gap-1 px-2 text-foreground active:bg-muted"
    >
      <Globe className="h-5 w-5" aria-hidden />
      {count > 0 && <span className="font-mono-ui text-xs tabular-nums">{count}</span>}
    </button>
  );
}
