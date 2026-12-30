import type { GitHubLooks, GitHubStartReport } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { clock, useNetworkStatus } from '../../../lib/networkStatus';
import { SettingsRow } from '../primitives';
import { type SettingsConfig } from '../types';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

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
    <section {...settingsPlaceProps('network')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">{settingsPlaceLabel('network')}</h2>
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
      {status?.gitHubStart && status.gitHubHour && <GitHubHour hour={status.gitHubHour} enforced={status.gitHubStart.enforced} />}
      <p className="text-xs text-muted-foreground px-4 mt-1">
        While Overdeck saves data, it reads GitHub less often and sends no other background requests. If it starts that way, it also
        does not resume agents or rebuild workspaces until you say so. What you do yourself works as usual.
      </p>
    </section>
  );
}

const plural = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`;

/** What a part of Overdeck looks for, in words. */
const LOOKED_FOR: Record<string, string> = {
  'github-state': 'The state of pull requests',
  'pr-facts': 'What is known of pull requests',
  'pr-cache': 'An older pull request',
  'pr-sync': 'The state of linked pull requests',
  'ci-repair': 'The state of CI',
  'pipeline-membership': 'What changed in the pipeline',
  'issue-poller': 'The list of tickets',
  'tracker-client': 'A ticket outside the list',
  'close-out': 'What the close-out looks for',
  'pr-adoption': 'A pull request that belongs to a ticket',
  'github-app': 'Whether your GitHub App is installed',
  review: 'What a review looks for',
  merge: 'What a merge looks for',
  lifecycle: 'What a ticket in work looks for',
  'ci-feedback': 'The reason why CI failed',
  ui: 'What an open page shows',
};
/** So long a look may wait without a word about it. */
const LATE_MS = 60_000;

const howLong = (ms: number) => (ms < 2 * 60_000 ? plural(Math.max(1, Math.round(ms / 1_000)), 'second') : plural(Math.round(ms / 60_000), 'minute'));

/** PAN-7648: whether a look had to wait for the limit. While that only counts, whether it would have had to. */
function Waited({ looks, enforced }: { looks: GitHubLooks; enforced: boolean }) {
  const { refused, longestGapMs, callers } = looks;
  if (refused === 0) return <> {enforced ? 'None had to wait.' : 'None would have to wait for the limit.'}</>;
  const late = callers.filter((row) => row.longestGapMs > LATE_MS);
  const waited = enforced ? 'had to wait' : 'would have had to wait for the limit, which only counts so far';
  return (
    <>
      {` ${refused} ${waited}, ${howLong(longestGapMs)} at most.`}
      {late.length > 0 && (
        <span data-testid="network-github-late" className="text-warning-foreground">
          {late.map((row) => ` ${LOOKED_FOR[row.caller] ?? 'Something in the background'} ${enforced ? 'was missing' : 'would have been missing'} for ${howLong(row.longestGapMs)}.`).join('')}
        </span>
      )}
    </>
  );
}

/** PAN-7648: the looks of the last hour after the start. */
function GitHubHour({ hour, enforced }: { hour: GitHubLooks; enforced: boolean }) {
  const now = useNow().getTime();
  const looks = `${plural(hour.wanted, 'look')} at GitHub.`;
  return (
    <p data-testid="network-github-hour" className="text-xs text-muted-foreground px-4 mt-1">
      {hour.endedAt === null ? `Since ${clock(hour.startedAt, now)}: ${looks}` : `The hour from ${clock(hour.startedAt, now)}: ${looks}`}
      <Waited looks={hour} enforced={enforced} />
    </p>
  );
}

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
        {start.looks && <Waited looks={start.looks} enforced={start.enforced} />}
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
                    <td data-label={work === undefined ? 'Automatic' : 'Looks'} className="pr-6 text-right">{row.automatic}</td>
                    {work !== undefined && <td data-label="Work" className="pr-6 text-right">{(row.work ?? 0) + row.writes}</td>}
                    <td data-label="You or an agent" className="pr-6 text-right">{row.deliberate}</td>
                    <td data-label="Connections" className="text-right">{row.connections}</td>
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
