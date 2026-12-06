/** PAN-6033 — a labeled band inside a Home section's list, then its rows. */
import type { HTMLAttributes, ReactNode } from 'react';

export function HomeSubgroup({
  label,
  sub,
  children,
  ...rest
}: { label: string; sub?: ReactNode; children?: ReactNode } & Omit<HTMLAttributes<HTMLDivElement>, 'children'>) {
  return (
    <div className="divide-y divide-border" {...rest}>
      <div className="list-group-bar flex flex-wrap items-baseline gap-x-2 px-4 py-1.5">
        <span className="text-xs font-medium text-foreground">{label}</span>
        {sub && <span className="text-xs text-muted-foreground">{sub}</span>}
      </div>
      {children}
    </div>
  );
}
