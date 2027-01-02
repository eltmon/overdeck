/**
 * PAN-6057 WI-16: the "Limited" mark on a conversation or agent row whose
 * session the usage-limit hold holds (D-2: the hold is the only source). A
 * gauge in the warning colour; the title says when the session continues.
 */
import { Gauge } from 'lucide-react';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import { formatClock } from './usageFormat';
import { useNow } from './useNow';

export function usageLimitMarkTitle(entry: UsageLimitHoldEntry, nowMs: number): string {
  if (!entry.resetsAt) return 'Usage limit reached · reset time unknown';
  const clock = formatClock(entry.resetsAt, nowMs);
  return entry.resumeMode === 'auto' && !entry.autoContinueCancelled
    ? `Continues automatically at ${clock}`
    : `Usage limit reached · resets ${clock}`;
}

export function UsageLimitMark({ entry, size }: { entry: UsageLimitHoldEntry; size: number }) {
  const title = usageLimitMarkTitle(entry, useNow());
  return (
    <span title={title} data-testid="usage-limit-mark" style={{ display: 'inline-flex', flex: 'none' }}>
      <Gauge size={size} style={{ color: 'var(--warning-foreground)' }} aria-label={title} />
    </span>
  );
}
