/**
 * PAN-6057 WI-19: a near-limit Needs-you row — "<Provider> <window> at <N>% ·
 * resets <clock>", Open usage (the widget's drill-in, D-14) and Dismiss.
 * Non-blocking: nothing waits on it.
 */
import { Gauge } from 'lucide-react';
import { dismissPlanUsageAlert, planUsageAlertTitle, type PlanUsageAlert } from '../../lib/planUsageAlerts';
import { openPlanUsage } from './ProviderLimitRows';
import { formatClock } from './usageFormat';
import { useNow } from './useNow';

export function PlanUsageAlertCard({ decision }: { decision: { id: string; planUsageAlert?: PlanUsageAlert } }) {
  const nowMs = useNow();
  const alert = decision.planUsageAlert;
  if (!alert) return null;
  const reset = alert.window.resetsAt ? ` · resets ${formatClock(alert.window.resetsAt, nowMs)}` : '';
  return (
    <div className="flex items-center gap-2 rounded-md border border-border px-2.5 py-2 text-[12.5px]" data-testid="plan-usage-alert-card">
      <Gauge size={13} className="flex-none" style={{ color: 'var(--warning-foreground)' }} aria-hidden />
      <span className="min-w-0 flex-1 truncate">
        {planUsageAlertTitle(alert)}
        <span className="text-muted-foreground">{reset}</span>
      </span>
      <button type="button" className="rounded-md border border-border px-1.5 py-0.5 text-[11.5px]" onClick={() => openPlanUsage(alert.provider)}>
        Open usage
      </button>
      <button type="button" className="rounded-md px-1.5 py-0.5 text-[11.5px] text-muted-foreground hover:bg-accent" onClick={() => dismissPlanUsageAlert(decision.id)}>
        Dismiss
      </button>
    </div>
  );
}
