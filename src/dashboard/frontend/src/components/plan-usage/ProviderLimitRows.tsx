/**
 * PAN-6057 WI-29: one provider's allowance windows as compact rows (label,
 * hairline bar with the pace tick, value), shared by the composer limits
 * readout and the /usage-limits banner (WI-28). A row opens the provider's
 * drill-in in the plan-usage widget (D-14) through OPEN_PLAN_USAGE_EVENT.
 */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageWindow } from '@overdeck/contracts';
import { MiniBar } from './planUsageShared';
import { activeAccount, formatClock, formatDuration, headline, minutesToReset, pace, shownPercent, unitWord, type UsageUnit } from './usageFormat';

/** Window event that opens the plan-usage popover on `detail.provider`'s drill-in. */
export const OPEN_PLAN_USAGE_EVENT = 'overdeck:open-plan-usage';

export function openPlanUsage(provider: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_PLAN_USAGE_EVENT, { detail: { provider } }));
}

/** D-17: the mean headline used % of the provider's enabled accounts; null with fewer than two. */
export function poolPercent(provider: PlanUsageProvider): number | null {
  const enabled = provider.accounts.filter((account: PlanUsageAccount) => account.status === 'ok' || account.status === 'fetching');
  if (enabled.length < 2) return null;
  const values = enabled.map((account) => headline(account)?.usedPercent ?? 0);
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function rowTitle(window: PlanUsageWindow, unit: UsageUnit, nowMs: number): string {
  const value = `${shownPercent(window.usedPercent, unit)}% ${unitWord(unit)}`;
  const parts = [`${window.label}: ${value}`];
  const paceInfo = pace(window, nowMs);
  if (paceInfo) parts.push(paceInfo.word);
  if (window.resetsAt) parts.push(`Resets in ${formatDuration(minutesToReset(window.resetsAt, nowMs))} · ${formatClock(window.resetsAt, nowMs)}`);
  parts.push('Open usage');
  return parts.join(' · ');
}

export function ProviderLimitRows({ provider, unit, nowMs }: { provider: PlanUsageProvider; unit: UsageUnit; nowMs: number }) {
  const account = activeAccount(provider);
  const pool = poolPercent(provider);
  return (
    <div className="flex flex-col" data-testid="provider-limit-rows">
      {(account?.windows ?? []).map((window) => (
        <button
          key={window.id}
          type="button"
          className="list-row flex items-center gap-2 rounded-md px-1.5 py-1 text-left text-[12px]"
          title={rowTitle(window, unit, nowMs)}
          data-testid="provider-limit-row"
          onClick={() => openPlanUsage(provider.id)}
        >
          <span className="w-[88px] shrink-0 truncate text-muted-foreground">{window.label}</span>
          <MiniBar window={window} unit={unit} width={96} nowMs={nowMs} />
          <span className="ml-auto font-mono-ui tabular-nums">{shownPercent(window.usedPercent, unit)}%</span>
        </button>
      ))}
      {pool !== null && (
        <div className="flex items-center gap-2 px-1.5 py-1 text-[12px]" data-testid="provider-limit-pool" title="Mean of every enabled account's tightest window">
          <span className="w-[88px] shrink-0 text-muted-foreground">Pool</span>
          <span className="relative inline-block h-[5px] w-[96px] shrink-0 rounded-sm bg-muted">
            <i className="absolute inset-y-0 left-0 rounded-sm bg-muted-foreground" style={{ width: `${shownPercent(pool, unit)}%` }} />
          </span>
          <span className="ml-auto font-mono-ui tabular-nums">{shownPercent(pool, unit)}%</span>
        </div>
      )}
    </div>
  );
}
