/**
 * The issue header's "today $X of $Y" (PAN-6057 WI-34, D-13).
 *
 * No per-issue budget can be set today (`setIssueBudget` has no caller), so
 * the only configured per-issue number is the Cloister cost limit
 * `cost_limits.per_issue_usd`: spend on the issue *today*. When it is set, the
 * costs route reports it with today's spend — summed the same way the cost
 * monitor that raises the alert sums it — and the alert threshold.
 */
import { Effect } from 'effect';

import { loadCloisterConfig, type CostLimitsConfig } from '../../../lib/cloister/config.js';
import { getDailyTrendsSync } from '../../../lib/overdeck/cost-sync.js';

export interface IssueDailyLimit {
  readonly limitUsd: number;
  readonly spentTodayUsd: number;
  readonly alertThreshold: number;
}

export interface IssueDailyLimitDeps {
  readonly costLimits: () => Promise<CostLimitsConfig | undefined>;
  readonly spentToday: (issueId: string) => number;
}

const DEFAULT_ALERT_THRESHOLD = 0.8;

const defaultDeps: IssueDailyLimitDeps = {
  costLimits: () => Effect.runPromise(loadCloisterConfig().pipe(Effect.map((config) => config.cost_limits))),
  spentToday: (issueId) => getDailyTrendsSync({ days: 1, issueId }).reduce((sum, trend) => sum + trend.totalCost, 0),
};

/** Null when no per-issue limit is configured, or when the config or costs cannot be read. */
export async function resolveIssueDailyLimit(issueId: string, deps: IssueDailyLimitDeps = defaultDeps): Promise<IssueDailyLimit | null> {
  try {
    const limits = await deps.costLimits();
    const limitUsd = limits?.per_issue_usd ?? 0;
    if (!(limitUsd > 0)) return null;
    const threshold = limits?.alert_threshold;
    return {
      limitUsd,
      spentTodayUsd: deps.spentToday(issueId),
      alertThreshold: typeof threshold === 'number' && threshold > 0 && threshold <= 1 ? threshold : DEFAULT_ALERT_THRESHOLD,
    };
  } catch {
    return null;
  }
}
