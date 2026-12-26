import { useNow } from '../hooks/useNow';
import { networkNotice, useNetworkStatus } from '../lib/networkStatus';
import { requestSettingsSection } from '../lib/settingsSection';

/**
 * The top bar's network chip (PAN-7396): offline, saving data, or old GitHub
 * data. Renders nothing otherwise. Neutral, because nothing waits for the
 * operator. The clock only ages the text; it asks nobody.
 */
export function NetworkStatusChip({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const status = useNetworkStatus();
  const now = useNow().getTime();
  const notice = status && networkNotice(status, now);
  if (!notice) return null;
  return (
    <button
      type="button"
      data-testid="network-status-chip"
      title={`${notice.detail} Click for the network settings.`}
      onClick={() => {
        requestSettingsSection('network');
        onOpenSettings?.();
      }}
      className="chrome-control max-w-[360px] truncate rounded-md px-1.5 py-1 text-[11px] font-medium tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {notice.text}
    </button>
  );
}
