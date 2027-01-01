import { CloudOff } from 'lucide-react';

import { useNetworkNotice } from '../lib/networkStatus';
import { requestSettingsSection } from '../lib/settingsSection';

/**
 * What the page says about the network (PAN-7396): offline, saving data, or old
 * GitHub data, and nothing otherwise. Neutral, because nothing waits for the
 * operator. One text, shown where there is room (PAN-7408): a chip in the top
 * bar, below 900 px or in a full bar (PAN-8332) a sign at the health dot instead,
 * a notice in the health menu, and a line on /m (`mobile/NetworkLine.tsx`). They
 * share one query.
 */
interface OpenSettings {
  onOpenSettings?: () => void;
}

function openNetworkSettings(onOpenSettings?: () => void): void {
  requestSettingsSection('network');
  onOpenSettings?.();
}

/** Shortened where the buttons beside it need the room; what comes first in the text matters most. */
export function NetworkStatusChip({ onOpenSettings }: OpenSettings) {
  const notice = useNetworkNotice();
  if (!notice) return null;
  return (
    <button
      type="button"
      data-testid="network-status-chip"
      title={`${notice.text}. ${notice.detail} Click for the network settings.`}
      onClick={() => openNetworkSettings(onOpenSettings)}
      className="chrome-control max-[899px]:hidden max-w-[140px] group-data-[out~=chip-words]/topbar:max-w-[140px] truncate rounded-md px-1.5 py-1 text-[11px] font-medium tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground min-[1440px]:max-w-[360px]"
    >
      {notice.text}
    </button>
  );
}

/** On the health dot, only where the bar has no room for the chip: below 900 px, or when full. The new-build arrow has the upper corner. Its text is the button's description. */
export const NETWORK_SIGN_ID = 'topbar-network-sign';
export function NetworkSign() {
  const notice = useNetworkNotice();
  if (!notice) return null;
  return (
    <span data-testid="network-sign" className="absolute -bottom-0.5 -right-0.5 min-[900px]:hidden group-data-[out~=chips]/topbar:block">
      <CloudOff className="h-3.5 w-3.5 text-foreground" aria-hidden="true" />
      <span id={NETWORK_SIGN_ID} className="sr-only">{notice.text}</span>
    </span>
  );
}

/** First in the health menu, at every width: on a phone the menu is longer than the window. */
export function NetworkMenuNotice({ onOpenSettings }: OpenSettings) {
  const notice = useNetworkNotice();
  if (!notice) return null;
  return (
    <section aria-label="Network" className="mb-3 rounded-md border border-border p-2 text-xs text-foreground">
      <p>{notice.detail}</p>
      <button
        type="button"
        onClick={() => openNetworkSettings(onOpenSettings)}
        className="mt-2 rounded-md border border-border px-2.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        Network settings
      </button>
    </section>
  );
}
