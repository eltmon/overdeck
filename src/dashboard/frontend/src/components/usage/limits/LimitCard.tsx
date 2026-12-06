/**
 * One Limits card (PAN-6056 WI-18, mockup `usage.js` limitCard): the pool's
 * window label, its used or left percentage with a pace icon, the refill or
 * reset line, the pooled bar, and "Used by": the top three issues whose cost
 * events were served by this provider's plan accounts since the window began.
 */
import type { PlanUsageProvider } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';

import { useMoneyFormat } from '../../../lib/displayCurrency';
import { navigateToIssue } from '../../AgentPillPopoverRow';
import { PACE_ICON } from '../../plan-usage/planUsageShared';
import { formatClock, formatDuration, health, minutesToReset, pace, shownPercent, unitWord, type UsageUnit } from '../../plan-usage/usageFormat';
import { fetchWindowIssues } from '../useUsageSpend';
import type { PoolWindow } from './poolMath';
import { PooledBar } from './PooledBar';

const HEALTH_TEXT: Record<string, string> = { warn: 'text-warning', crit: 'text-destructive', exhausted: 'text-destructive' };

/** When the window began: the earliest (reset − length) among the pool's segments. */
export function windowStart(pool: PoolWindow): string | null {
  const starts = pool.segments.flatMap((segment) => {
    const reset = segment.resetsAt ? Date.parse(segment.resetsAt) : NaN;
    const minutes = segment.window.windowMinutes;
    return Number.isFinite(reset) && minutes !== null ? [reset - minutes * 60_000] : [];
  });
  return starts.length > 0 ? new Date(Math.min(...starts)).toISOString() : null;
}

function UsedBy({ providerId, pool }: { providerId: string; pool: PoolWindow }) {
  const { formatCost } = useMoneyFormat();
  const since = windowStart(pool);
  const accountKeys = [`${providerId}:native`, `${providerId}:pool`];
  const issues = useQuery({
    queryKey: ['usage-window-issues', accountKeys.join(','), since],
    queryFn: () => fetchWindowIssues(accountKeys, since!, 3),
    enabled: since !== null,
    staleTime: 5 * 60_000,
  });
  if (!issues.data || issues.data.length === 0) return null;
  return (
    <div className="mt-2 border-t border-border pt-2 text-xs" data-testid="limit-used-by">
      <div className="mb-1 text-muted-foreground">Used by</div>
      {issues.data.map((issue) => (
        <div key={issue.issueId} className="flex items-center justify-between gap-2 py-0.5">
          {issue.kind === 'issue' ? (
            <button type="button" className="font-mono-ui text-foreground hover:underline" onClick={() => navigateToIssue(issue.issueId)}>
              {issue.issueId}
            </button>
          ) : (
            <span className="text-muted-foreground">{issue.issueId.charAt(0) + issue.issueId.slice(1).toLowerCase()}</span>
          )}
          <span className="font-mono-ui text-signal-cost-foreground">{formatCost(issue.cost)}</span>
        </div>
      ))}
    </div>
  );
}

export function LimitCard({ provider, pool, unit, nowMs }: { provider: PlanUsageProvider; pool: PoolWindow; unit: UsageUnit; nowMs: number }) {
  const first = pool.segments[0]!;
  const pooled = pool.segments.length > 1;
  const level = health(pool.usedPercent, pool.segments.every((segment) => segment.window.limitReached));
  const windowPace = pace({ ...first.window, usedPercent: pool.usedPercent }, nowMs);
  const Icon = windowPace ? PACE_ICON[windowPace.key] : null;
  const toReset = minutesToReset(first.resetsAt, nowMs);
  return (
    <div className="rounded-md border border-border bg-card p-3" data-testid={`limit-card-${pool.key}`}>
      <div className="text-xs text-muted-foreground">
        {pool.label}{pool.kind === 'session' && <span> · 5h</span>}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className={`font-mono-ui text-2xl ${HEALTH_TEXT[level] ?? ''}`}>{Math.round(shownPercent(pool.usedPercent, unit))}%</span>
        <span className="text-xs text-muted-foreground">{unitWord(unit)}</span>
        {windowPace && Icon && (
          <span title={windowPace.tip} className="text-muted-foreground"><Icon className="h-3.5 w-3.5" aria-label={windowPace.word} /></span>
        )}
      </div>
      <div className="mb-2 text-xs text-muted-foreground">
        {pooled ? (
          <>↻ +<span className="font-mono-ui">{Math.round(pool.refillPercent)}%</span> in <span className="font-mono-ui">{formatDuration(pool.refillInMinutes)}</span> · {pool.segments.length} accounts pooled</>
        ) : toReset !== null ? (
          <>Resets {formatClock(first.resetsAt, nowMs)} · in <span className="font-mono-ui">{formatDuration(toReset)}</span></>
        ) : null}
      </div>
      <PooledBar pool={pool} unit={unit} nowMs={nowMs} />
      <UsedBy providerId={provider.id} pool={pool} />
    </div>
  );
}
