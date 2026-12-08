// PAN-6327: the pickup status as one squared badge, shared by the backlog
// list's Pickup column and the forecast cards, so both use the issue view's
// words. A second badge marks Blocks main (its pull request merges alone).
import { cn } from '../../lib/utils';
import { PICKUP_TONE_CLASS, type PickupStatus } from './pickupStatus';

const BADGE_CLASS = 'px-1.5 py-0.5 rounded-[4px] border text-[10.5px] font-medium whitespace-nowrap';

export function PickupBadge({ status }: { status: PickupStatus }) {
  return (
    <span
      data-testid="backlog-pickup-badge"
      data-status={status.key}
      title={status.verdict}
      className={cn(BADGE_CLASS, PICKUP_TONE_CLASS[status.tone])}
    >
      {status.label}
    </span>
  );
}

export function BlocksMainBadge() {
  return (
    <span
      data-testid="backlog-blocks-main-badge"
      title="Its pull request merges on its own, without waiting for a batch."
      className={cn(BADGE_CLASS, PICKUP_TONE_CLASS.bad)}
    >
      Blocks main
    </span>
  );
}
