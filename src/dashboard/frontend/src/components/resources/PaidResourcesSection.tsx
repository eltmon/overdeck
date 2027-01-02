import { useNow } from '../../hooks/useNow';
import type { PaidMachine, PaidResourcesSnapshot } from '../../types';
import { relativeTime } from '../AgentPillPopoverRow';
import { IssueOpener } from '../issue-link/IssueOpener';
import { Money } from '../shared/Money';

/**
 * PAN-5840 WI-4: "What you're paying for" — the Fly machines this host
 * started, with a total line. Absent unless there is a machine or a read
 * error to show (D8).
 * No Stop or Destroy here: every action belongs to PAN-5845 (D2).
 */
interface PaidResourcesSectionProps {
  paid?: PaidResourcesSnapshot | null;
  now?: number;
}

export function PaidResourcesSection({ paid, now: nowOverride }: PaidResourcesSectionProps) {
  const tick = useNow();
  const now = nowOverride ?? tick.getTime();
  if (!paid || (paid.machines.length === 0 && paid.error === null)) return null;

  const priced = paid.machines.filter((machine) => machine.usdPerHour !== null);
  const unpricedCount = paid.machines.length - priced.length;
  const perHour = priced.reduce((sum, machine) => sum + (machine.usdPerHour ?? 0), 0);
  // A machine without a recorded month adds nothing; a total of none is "not measured", not $0.
  const monthly = priced.filter((machine) => machine.usdMonthToDate !== null);
  const month = monthly.reduce((sum, machine) => sum + (machine.usdMonthToDate ?? 0), 0);

  return (
    <section className="mb-6" aria-label="What you're paying for">
      <div className="mb-2">
        <div className="eyebrow">Paying</div>
        <h2 className="text-[15px] font-semibold text-foreground">What you're paying for</h2>
        <p className="text-xs text-muted-foreground">
          Remote machines this host started. {paid.priceSource === null ? 'Prices: not measured yet.' : `Prices: ${paid.priceSource}.`}
        </p>
        {paid.error !== null && (
          <p className="text-xs text-muted-foreground">Couldn't read Fly Machines: {paid.error}. Showing the last good list.</p>
        )}
      </div>
      {paid.machines.length > 0 && (
        <table className="w-full border border-border text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs uppercase text-muted-foreground">
              <th className="px-3 py-2 font-medium">Provider</th>
              <th className="px-3 py-2 font-medium">Name</th>
              <th className="px-3 py-2 font-medium">State</th>
              <th className="px-3 py-2 font-medium">Size</th>
              <th className="px-3 py-2 font-medium">Region</th>
              <th className="px-3 py-2 font-medium">Started</th>
              <th className="px-3 py-2 font-medium">Owner</th>
              <th className="px-3 py-2 text-right font-medium">Per hour</th>
              <th className="px-3 py-2 text-right font-medium">This month</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {paid.machines.map((machine) => (
              <tr key={machine.id} className="list-row" data-row-id={`paid:${machine.id}`}>
                <td className="px-3 py-2 text-foreground">Fly Machine</td>
                <td className="px-3 py-2">
                  <span className="block text-foreground">{machine.name}</span>
                  <span className="block font-mono-ui text-xs text-muted-foreground">{machine.id}</span>
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-foreground">{machineStateText(machine)}</td>
                <td className="px-3 py-2 text-foreground">{sizeText(machine)}</td>
                <td className="px-3 py-2 font-mono-ui text-xs text-foreground">{machine.region}</td>
                <td className="px-3 py-2 text-muted-foreground">{machine.createdAt ? relativeTime(machine.createdAt, now) : 'unknown'}</td>
                <td className="px-3 py-2"><OwnerCell machine={machine} /></td>
                <td className="px-3 py-2 text-right"><Money usd={machine.usdPerHour} suffix={machine.usdPerHour === null ? undefined : '/h'} empty="not measured" className="font-mono-ui tabular-nums text-signal-cost-foreground" /></td>
                <td className="px-3 py-2 text-right"><Money usd={machine.usdMonthToDate} empty="not measured" className="font-mono-ui tabular-nums text-signal-cost-foreground" /></td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-border">
              <td className="px-3 py-2 text-foreground" colSpan={7}>
                Total · {paid.machines.length} {paid.machines.length === 1 ? 'machine' : 'machines'}
                {priced.length > 0 && unpricedCount > 0 && <span className="text-muted-foreground"> ({unpricedCount} not measured)</span>}
              </td>
              <td className="px-3 py-2 text-right"><Money usd={priced.length > 0 ? perHour : null} suffix={priced.length > 0 ? '/h' : undefined} empty="not measured" className="font-mono-ui tabular-nums text-signal-cost-foreground" /></td>
              <td className="px-3 py-2 text-right"><Money usd={monthly.length > 0 ? month : null} empty="not measured" className="font-mono-ui tabular-nums text-signal-cost-foreground" /></td>
            </tr>
          </tfoot>
        </table>
      )}
    </section>
  );
}

export function machineStateText(machine: PaidMachine): string {
  if (machine.state === 'started') {
    return machine.owner.kind === 'issue' && !machine.ownerHasLiveAgent ? 'Running · no live agent' : 'Running';
  }
  if (machine.state === 'stopped') return 'Stopped';
  if (machine.state === 'suspended') return 'Suspended';
  return machine.state.charAt(0).toUpperCase() + machine.state.slice(1);
}

function sizeText(machine: PaidMachine): string {
  if (!machine.size) return 'unknown';
  if (machine.memoryMb === null) return machine.size;
  const gb = machine.memoryMb / 1024;
  return `${machine.size} · ${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
}

function OwnerCell({ machine }: { machine: PaidMachine }) {
  if (machine.owner.kind === 'linked-machine') {
    return <span className="text-foreground">Linked machine {machine.owner.id}</span>;
  }
  return <IssueOpener issueId={machine.owner.id} className="font-mono-ui text-xs text-foreground underline-offset-2" />;
}

