/**
 * MobileBrowserScreen — the Browser tab's body (PAN-6051 D-3): the tab list, or one tab full
 * screen when the route names it.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';
import { ChevronLeft } from 'lucide-react';

import { MobileScreenHeader } from '../brand';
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
  return (
    <div className="flex h-full flex-col" data-component="mobile-browser-tab">
      <MobileScreenHeader
        leading={
          <button type="button" aria-label="Back to tabs" onClick={onBack} className="-ml-2 flex min-h-11 min-w-11 items-center justify-center">
            <ChevronLeft className="h-5 w-5" aria-hidden />
          </button>
        }
        title="Browser"
      />
    </div>
  );
}
