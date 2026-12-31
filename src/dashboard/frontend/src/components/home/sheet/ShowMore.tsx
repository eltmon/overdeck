/**
 * PAN-6033 — shows the first `limit` rows, then a "Show <n> more" button that
 * reveals the rest in place and becomes "Show fewer" (FR-8). `keepLine`: the line has
 * its room also while no further row is known (PAN-8285).
 */
import { useState, type ReactNode } from 'react';
import { cn } from '../../../lib/utils';

function defaultMoreLabel(n: number): string {
  return `Show ${n} more`;
}

export function ShowMore({
  rows,
  limit,
  moreLabel = defaultMoreLabel,
  fewerLabel = 'Show fewer',
  keepLine = false,
}: {
  rows: ReactNode[];
  limit: number;
  moreLabel?: (n: number) => string;
  fewerLabel?: string;
  keepLine?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const hidden = rows.length - limit;
  return (
    <>
      {expanded ? rows : rows.slice(0, limit)}
      {(hidden > 0 || keepLine) && (
        <div className={cn('px-4 py-2', hidden <= 0 && 'invisible')}>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="text-xs font-medium text-primary-ink hover:underline hover:underline-offset-[3px]"
          >
            {expanded ? fewerLabel : moreLabel(hidden)}
          </button>
        </div>
      )}
    </>
  );
}
