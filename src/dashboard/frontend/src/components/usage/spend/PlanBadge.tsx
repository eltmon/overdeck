/**
 * A cost served by plan accounts (PAN-6056, #570): a subscription covers it,
 * so the API-price figure is not money spent. planShare 1 ⇒ the cost in the
 * muted colour with PLAN; between 0 and 1 ⇒ PLAN N%; 0 ⇒ the plain cost.
 * PLAN is taxonomy, so the badge is neutral (style guide: one signal per row).
 */
import type { ReactNode } from 'react';

export function PlanBadge({ planShare }: { planShare: number }) {
  if (planShare <= 0) return null;
  const label = planShare >= 0.995 ? 'PLAN' : `PLAN ${Math.round(planShare * 100)}%`;
  return (
    <span
      data-testid="plan-badge"
      title="Served by a plan account: a subscription covers this; the figure is the API-price equivalent"
      className="ml-1.5 rounded-md border border-border px-1 py-px font-mono text-[10px] text-muted-foreground"
    >
      {label}
    </span>
  );
}

/** A cost cell: muted when a plan covered all of it, with its PLAN badge. */
export function PlanCost({ planShare, children }: { planShare: number; children: ReactNode }) {
  return (
    <span className="inline-flex items-baseline justify-end">
      <span className={planShare >= 0.995 ? 'text-muted-foreground' : 'text-signal-cost-foreground'}>{children}</span>
      <PlanBadge planShare={planShare} />
    </span>
  );
}
