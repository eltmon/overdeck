/**
 * Settings → Browser → Browser identity (PAN-6044, PRD §5.15, ORCA-17): Standard presents
 * Chromium honestly; Chrome-compatible adds the Google Chrome brand. Applies to new tabs.
 */
import type { BrowserIdentityMode } from '@overdeck/contracts';
import { Segmented } from './Segmented';
import { useBrowserSettings, useWriteBrowserSettings } from './browserSettingsApi';

const OPTIONS: ReadonlyArray<{ value: BrowserIdentityMode; label: string }> = [
  { value: 'standard', label: 'Standard' },
  { value: 'chrome', label: 'Chrome-compatible' },
];

export function IdentityPanel() {
  const { data, error } = useBrowserSettings();
  const write = useWriteBrowserSettings();
  return (
    <div>
      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">User agent</span>
          <p className="text-xs text-muted-foreground mt-0.5">Takes effect for new tabs.</p>
        </div>
        <Segmented
          label="User agent"
          value={data?.identity}
          options={OPTIONS}
          onChange={(identity) => write.mutate({ identity })}
          disabled={!data || write.isPending}
        />
      </div>
      {(error ?? write.error) && <p className="text-xs text-destructive">{(error ?? write.error)!.message}</p>}
    </div>
  );
}
