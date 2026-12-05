/**
 * One account of a pooled Limits bar (PAN-6056 WI-18, mockup `usage.js`
 * segCard): its plan and capacity weight, how it is reached, used or left,
 * the reset, even pace and what its reset restores to the pool. The snapshot
 * carries no emails; clicking asks the admin-only email route.
 */
import { useState } from 'react';

import { fetchPlanUsageEmails } from '../../plan-usage/planUsageShared';
import { evenPaceLeft, formatClock, formatDuration, initials, minutesToReset, shownPercent, unitWord, type UsageUnit } from '../../plan-usage/usageFormat';
import type { PoolSegment } from './poolMath';

export interface SegmentPopoverProps {
  segment: PoolSegment;
  pooled: boolean;
  unit: UsageUnit;
  nowMs: number;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-0.5">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

export function SegmentPopover({ segment, pooled, unit, nowMs, onPointerEnter, onPointerLeave }: SegmentPopoverProps) {
  /** undefined: not asked yet; null: none on record or not readable. */
  const [email, setEmail] = useState<string | null | undefined>(undefined);
  const reveal = async () => {
    const emails = await fetchPlanUsageEmails();
    setEmail(emails ? emails[segment.accountKey] ?? null : null);
  };
  const { account, window } = segment;
  const toReset = minutesToReset(segment.resetsAt, nowMs);
  const even = evenPaceLeft(window, nowMs);
  return (
    <div
      role="dialog"
      aria-label={segment.label}
      data-testid="segment-popover"
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
      className="absolute left-0 top-full z-30 mt-2 w-72 rounded-md border border-border bg-popover p-3 text-xs shadow-md"
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-muted text-[11px] font-medium">{initials(segment.label)}</span>
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium">{segment.label}</div>
          <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => void reveal()}>
            {email === undefined ? 'Click to reveal email' : <span className="font-mono-ui">{email ?? 'No email on record'}</span>}
          </button>
        </div>
      </div>
      <Row label="Plan">
        {segment.plan ?? 'Unknown'}
        {segment.weightInferred && <span className="text-muted-foreground"> · weight <span className="font-mono-ui">{segment.weight}</span> · inferred</span>}
      </Row>
      <Row label={account.isNative ? 'Signed in' : 'Via'}>{account.isNative ? account.label : 'CLIProxy pool'}</Row>
      <Row label={unit === 'left' ? 'Left' : 'Used'}><span className="font-mono-ui">{Math.round(shownPercent(segment.usedPercent, unit))}%</span> {unitWord(unit)}</Row>
      {toReset !== null && (
        <Row label="Resets">{formatClock(segment.resetsAt, nowMs)} · in <span className="font-mono-ui">{formatDuration(toReset)}</span></Row>
      )}
      {even !== null && <Row label="Even pace"><span className="font-mono-ui">{even}%</span> left by now</Row>}
      {pooled && (
        <Row label="Restores">+<span className="font-mono-ui">{Math.round(segment.share * segment.usedPercent)}%</span> of pool</Row>
      )}
    </div>
  );
}
