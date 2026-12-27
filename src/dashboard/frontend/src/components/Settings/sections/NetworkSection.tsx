import type { GitHubStartReport } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { clock, useNetworkStatus } from '../../../lib/networkStatus';
import { SettingsRow } from '../primitives';
import { type SettingsConfig } from '../types';

type DataMode = NonNullable<NonNullable<SettingsConfig['network']>['data_mode']>;

const MODES: ReadonlyArray<{ value: DataMode; label: string; does: string }> = [
  { value: 'normal', label: 'Never', does: 'Full speed on every connection, hotspots too.' },
  { value: 'auto', label: 'On hotspots', does: 'Saves data on an iPhone hotspot, and on any connection this computer marks as metered.' },
  { value: 'low', label: 'Always', does: 'Saves data on every connection.' },
];

interface NetworkSectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig) => void;
}

/** PAN-7396: `network.data_mode`. It applies when it is saved; nothing restarts. */
export function NetworkSection({ formData, onSettingsChange }: NetworkSectionProps) {
  const mode = MODES.find(({ value }) => value === formData.network?.data_mode) ?? MODES[0]!;
  const status = useNetworkStatus();
  const now = status?.dataMode;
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
      {status?.gitHubStart && <GitHubStart start={status.gitHubStart} />}
      <p className="text-xs text-muted-foreground px-4 mt-1">
        While Overdeck saves data, it reads GitHub less often and sends no other background requests. If it starts that way, it also
        does not resume agents or rebuild workspaces until you say so. What you do yourself works as usual.
      </p>
    </section>
  );
}

const plural = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`;

/** PAN-7438: what the last start of the server and its Deacon asked GitHub. */
function GitHubStart({ start }: { start: GitHubStartReport }) {
  const now = useNow().getTime();
  const { startedAt, endedAt, automatic, work, writes, limit, connections, deliberate, callers } = start;
  const minutes = endedAt === null ? null : Math.floor((endedAt - startedAt + 1_000) / 60_000); // It can end a millisecond early.
  // An older server counts looks and work together, and the goal is for looks alone (PAN-7520).
  const requests = work === undefined
    ? `${plural(automatic, 'automatic request')} to GitHub`
    : `${plural(automatic, 'look')} at GitHub (goal: at most ${limit}) and ${plural(work + writes, 'request')} for work such as reviews and merges`;
  return (
    <div data-testid="network-github-start" className="text-xs text-muted-foreground px-4 mt-1">
      <p>
        {minutes === null
          ? `This start so far: ${requests}, over ${plural(connections, 'connection')}.`
          : `Last start, ${clock(startedAt, now)}: ${requests}, in ${minutes === 0 ? 'less than a minute' : plural(minutes, 'minute')} and over ${plural(connections, 'connection')}.`}
        {deliberate > 0 && ` ${deliberate} more ${deliberate === 1 ? 'was' : 'were'} for what you or an agent did.`}
      </p>
      {callers.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer hover:text-foreground">By part of Overdeck</summary>
          <div className="my-2 overflow-x-auto">
            <table className="tabular-nums">
              <thead>
                <tr className="text-left">
                  <th className="pr-6 font-medium">Part</th>
                  <th className="pr-6 font-medium">Process</th>
                  <th className="pr-6 text-right font-medium">{work === undefined ? 'Automatic' : 'Looks'}</th>
                  {work !== undefined && <th className="pr-6 text-right font-medium">Work</th>}
                  <th className="pr-6 text-right font-medium">You or an agent</th>
                  <th className="text-right font-medium">Connections</th>
                </tr>
              </thead>
              <tbody>
                {callers.map((row) => (
                  <tr key={`${row.from} ${row.caller}`}>
                    <td className="pr-6 font-mono-ui text-foreground">{row.caller}</td>
                    <td className="pr-6">{row.from === 'deacon' ? 'Deacon' : 'Server'}</td>
                    <td className="pr-6 text-right">{row.automatic}</td>
                    {work !== undefined && <td className="pr-6 text-right">{(row.work ?? 0) + row.writes}</td>}
                    <td className="pr-6 text-right">{row.deliberate}</td>
                    <td className="text-right">{row.connections}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
