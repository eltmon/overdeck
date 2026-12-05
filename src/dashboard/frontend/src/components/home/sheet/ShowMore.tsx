/**
 * PAN-6033 — shows the first `limit` rows, then a "Show <n> more" button that
 * reveals the rest in place and becomes "Show fewer" (FR-8).
 */
import { useState, type ReactNode } from 'react';

function defaultMoreLabel(n: number): string {
  return `Show ${n} more`;
}

export function ShowMore({
  rows,
  limit,
  moreLabel = defaultMoreLabel,
  fewerLabel = 'Show fewer',
  footerClassName = 'px-4 py-2',
}: {
  rows: ReactNode[];
  limit: number;
  moreLabel?: (n: number) => string;
  fewerLabel?: string;
  /** The button's wrapper; a grid passes `col-span-full`. */
  footerClassName?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const hidden = rows.length - limit;
  if (hidden <= 0) return <>{rows}</>;
  return (
    <>
      {expanded ? rows : rows.slice(0, limit)}
      <div className={footerClassName}>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="text-xs font-medium text-primary-ink hover:underline hover:underline-offset-[3px]"
        >
          {expanded ? fewerLabel : moreLabel(hidden)}
        </button>
      </div>
    </>
  );
}
