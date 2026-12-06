/** The Usage page's Machines section (PAN-6056 WI-20): the former Costs page Machines tab, the unchanged fleet usage table. */
import { FleetUsagePanel } from '../../costs/FleetUsagePanel';

export function MachinesSection() {
  return (
    <section className="flex flex-col gap-2 rounded-md border border-border bg-card p-3" data-testid="usage-machines">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-sm font-medium">Machines</h2>
        <span className="text-xs text-muted-foreground">Fleet usage from linked machines, duplicates removed</span>
      </div>
      <FleetUsagePanel />
    </section>
  );
}
