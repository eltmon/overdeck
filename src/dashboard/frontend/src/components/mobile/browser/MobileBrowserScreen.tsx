/**
 * MobileBrowserScreen — the Browser tab's body (PAN-6051 D-3): the tab list, or one tab full
 * screen when the route names it.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';

import { MobileBrowserTab } from './MobileBrowserTab';
import { MobileBrowserTabs } from './MobileBrowserTabs';

export interface MobileBrowserScreenProps {
  readonly tabId: string | null;
  readonly owner: BrowserTabOwner | null;
  readonly onOpen: (tabId: string) => void;
  /** Leaves the tab viewer for the list it came from. */
  readonly onBack: () => void;
}

export function MobileBrowserScreen({ tabId, owner, onOpen, onBack }: MobileBrowserScreenProps) {
  if (tabId === null) return <MobileBrowserTabs owner={owner} onOpen={onOpen} />;
  return <MobileBrowserTab key={tabId} tabId={tabId} onBack={onBack} />;
}
