// PAN-6327: the backlog list's Pickup column. One badge with the pickup status
// (the same words the issue view uses), plus Blocks main when the label is on.
// The page computes every row's status once and passes it in.
import { BlocksMainBadge, PickupBadge } from './PickupBadge';
import type { PickupStatus } from './pickupStatus';

export function BacklogPickupCell({ status, blocksMain }: { status?: PickupStatus; blocksMain: boolean }) {
  if (!status) return <span data-testid="backlog-pickup-cell" className="text-muted-foreground">—</span>;
  return (
    <span data-testid="backlog-pickup-cell" className="inline-flex flex-wrap items-center gap-1">
      <PickupBadge status={status} />
      {blocksMain ? <BlocksMainBadge /> : null}
    </span>
  );
}
