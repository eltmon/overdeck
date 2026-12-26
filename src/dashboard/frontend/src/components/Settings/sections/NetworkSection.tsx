import { useNetworkStatus } from '../../../lib/networkStatus';
import { SettingsRow } from '../primitives';
import { type SettingsConfig } from '../types';

type DataMode = NonNullable<NonNullable<SettingsConfig['network']>['data_mode']>;

const MODES: ReadonlyArray<{ value: DataMode; label: string; does: string }> = [
  { value: 'auto', label: 'Automatic', does: 'Saves data on an iPhone hotspot, and on any connection this computer marks as metered.' },
  { value: 'normal', label: 'Never save data', does: 'Uses the network normally on every connection.' },
  { value: 'low', label: 'Always save data', does: 'Saves data on every connection.' },
];

interface NetworkSectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig) => void;
}

/** PAN-7396: `network.data_mode`. It applies when it is saved; nothing restarts. */
export function NetworkSection({ formData, onSettingsChange }: NetworkSectionProps) {
  const mode = MODES.find(({ value }) => value === formData.network?.data_mode) ?? MODES[0]!;
  const now = useNetworkStatus()?.dataMode;
  return (
    <section id="network" className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">Network</h2>
      <SettingsRow label="Save data" description={mode.does}>
        <select
          aria-label="Save data"
          value={mode.value}
          onChange={(event) => onSettingsChange({ ...formData, network: { ...formData.network, data_mode: event.target.value as DataMode } })}
          className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary max-w-[200px]"
        >
          {MODES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
      </SettingsRow>
      {now && (
        <p data-testid="network-data-mode-now" className="text-xs text-muted-foreground px-4 mt-1">
          {now.low ? `Saving data now: ${now.reason ?? 'on'}.` : 'Not saving data now.'}
        </p>
      )}
      <p className="text-xs text-muted-foreground px-4 mt-1">
        While Overdeck saves data, it reads GitHub less often and sends no other background requests. If it starts that way, it also
        does not resume agents or rebuild workspaces until you say so. What you do yourself works as usual.
      </p>
    </section>
  );
}
