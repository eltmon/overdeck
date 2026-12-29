/**
 * The Usage page's Cost and Tokens view (PAN-6056 FR-15, mockup `usage.js`
 * spendView): the period total with its session count and unpriced note, the
 * week / today / cache-savings figures, providers ranked, the chart, a totals
 * strip, share bars and the 42-day heatmap, then the sections later items add.
 * "Spend this week" and "Today" come from `GET /api/costs/summary`, the
 * numbers Project home shows; everything else from `GET /api/usage/spend`.
 */
import { useQuery } from '@tanstack/react-query';
import { Info, TriangleAlert } from 'lucide-react';
import { useState } from 'react';

import { useMoneyFormat } from '../../../lib/displayCurrency';
import { formatShare, formatTokenCount, PERIOD_PHRASE, providerColor, providerName, unknownCacheWriteText } from '../format';
import { COSTS_SUMMARY_QUERY_KEY } from '../useUsageSpend';
import type { UsageSpendState } from '../spendState';
import type { UsageBucket, UsageCoverage, UsageModelRow } from '../usageTypes';
import { BudgetReservationsSection } from './BudgetReservationsSection';
import { Breakdown } from './Breakdown';
import { Heatmap } from './Heatmap';
import { MachinesSection } from './MachinesSection';
import { DoubleCountedNotice, type DoubleCounted } from './DoubleCountedNotice';
import { LateUsageNotice, type LateUsage } from './LateUsageNotice';
import { MadeUpNotice } from './MadeUpNotice';
import { ModelDialog } from './ModelDialog';
import { OverdeckStats } from './OverdeckStats';
import { RecentSessions } from './RecentSessions';
import { ShareCard } from './ShareCard';
import { ShareBar } from './ShareBars';
import { UsageChart } from './UsageChart';


interface SummaryWindow { totalCost: number }
interface CostSummary { today?: SummaryWindow; week?: SummaryWindow; month?: SummaryWindow; madeUpSince?: string | null; doubleCounted?: DoubleCounted | null; lateUsage?: LateUsage | null }

async function fetchCostSummary(): Promise<CostSummary> {
  const res = await fetch('/api/costs/summary');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<CostSummary>;
}

const COVERAGE_WORDS: Record<UsageCoverage['status'], string> = {
  ok: 'ok',
  offline: 'offline',
  unsupported: 'runs an older Overdeck',
  error: 'did not answer',
};

function rankProviders(series: UsageBucket[]): Array<{ provider: string; cost: number; tokens: number }> {
  const sums = new Map<string, { cost: number; tokens: number }>();
  for (const bucket of series) {
    for (const [provider, value] of Object.entries(bucket.byProvider)) {
      const sum = sums.get(provider) ?? { cost: 0, tokens: 0 };
      sum.cost += value.cost;
      sum.tokens += value.tokens;
      sums.set(provider, sum);
    }
  }
  return [...sums.entries()].map(([provider, sum]) => ({ provider, ...sum }));
}

/** The plan share of a model over its request row and its advisor row. */
function modelPlanShare(rows: UsageModelRow[], model: string): number {
  const own = rows.filter((row) => row.model === model);
  const cost = own.reduce((sum, row) => sum + row.cost, 0);
  return cost > 0 ? own.reduce((sum, row) => sum + row.planShare * row.cost, 0) / cost : 0;
}

function Figure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="font-mono-ui text-sm">{children}</div>
    </div>
  );
}

export function SpendView({ metric, state, data, isLoading, error, onOpenPrices }: UsageSpendState) {
  const { formatCost } = useMoneyFormat();
  const summary = useQuery({ queryKey: [COSTS_SUMMARY_QUERY_KEY], queryFn: fetchCostSummary, staleTime: 60_000 });
  const [modelOpen, setModelOpen] = useState<string | null>(null);
  const isCost = metric === 'cost';
  const money = (usd: number) => <span className="text-signal-cost-foreground">{formatCost(usd)}</span>;

  if (error) return <div className="text-sm text-destructive" data-testid="usage-spend-view">Could not load usage: {error.message}</div>;
  if (isLoading || !data) return <div className="text-sm text-muted-foreground" data-testid="usage-spend-view">Reading usage…</div>;

  const { totals } = data;
  const hourly = state.period === 'today' || state.period === '24h';
  const ranked = rankProviders(data.series).sort((a, b) => (isCost ? b.cost - a.cost : b.tokens - a.tokens));
  const missing = (data.coverage ?? []).filter((machine) => machine.status !== 'ok');
  const tokenParts = data.shares.tokens;

  return (
    <div className="flex flex-col gap-4" data-testid="usage-spend-view">
      {missing.length > 0 && (
        <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm" role="status" data-testid="usage-coverage-notice">
          <TriangleAlert className="h-3.5 w-3.5 text-warning" aria-hidden />
          Totals leave out {missing.map((machine) => `${machine.label} (${COVERAGE_WORDS[machine.status]})`).join(', ')}.
        </div>
      )}
      <MadeUpNotice since={summary.data?.madeUpSince} />
      <DoubleCountedNotice corrected={summary.data?.doubleCounted} />
      <LateUsageNotice added={summary.data?.lateUsage} />

      <div className="grid grid-cols-1 gap-6 @[768px]/usage:grid-cols-2">
        <div className="flex flex-col gap-2">
          <div className="eyebrow">{isCost ? 'API-price estimate' : 'Processed tokens'} · {PERIOD_PHRASE[state.period]}</div>
          {/* PAN-7112: the display size follows the page, not the window. Ledger has a size of its own. */}
          <div
            className="display-xl font-mono-ui [overflow-wrap:anywhere] [[data-theme=broadsheet]_&]:[--display-xl-size:clamp(2.5rem,12cqw,4.5rem)] [[data-theme=blueprint]_&]:[--display-xl-size:clamp(2.5rem,12cqw,4.5rem)]"
            data-testid="usage-total"
          >
            {isCost ? money(totals.cost) : formatTokenCount(totals.tokens.processed)}
          </div>
          <div className="flex items-center gap-1 text-sm text-muted-foreground">
            <span className="font-mono-ui">{totals.sessions.toLocaleString()}</span> sessions{isCost && ' · API estimate'}
            {isCost && (
              <span
                data-testid="unpriced-tip"
                title={`API estimate excludes ${formatShare(totals.unpricedShare)} unpriced records: models with no known price. Set one in Model prices.`}
                aria-label={`API estimate excludes ${formatShare(totals.unpricedShare)} unpriced records`}
              >
                <Info className="h-3 w-3" aria-hidden />
              </span>
            )}
          </div>
          {isCost && totals.unknownCacheWrite > 0 && (
            <div className="text-xs text-muted-foreground" data-testid="usage-low-estimate">{unknownCacheWriteText(totals.unknownCacheWrite)}</div>
          )}
          <div className="mt-1 grid grid-cols-3 gap-3">
            <Figure label="Spend this week · all projects">{typeof summary.data?.week?.totalCost === 'number' ? money(summary.data.week.totalCost) : '—'}</Figure>
            <Figure label="Today">{typeof summary.data?.today?.totalCost === 'number' ? money(summary.data.today.totalCost) : '—'}</Figure>
            <Figure label="Cache savings">{money(totals.cacheSavings)}</Figure>
          </div>
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <Info className="h-3 w-3" aria-hidden />
            Same cost events as Project home and issue cost cards. List API prices, not your plan bill.
          </div>
        </div>
        <div className="flex flex-col gap-1" data-testid="usage-ranked-providers">
          {ranked.map((row) => (
            <div key={row.provider} className="list-row flex items-baseline gap-2 rounded-sm px-1 py-1 text-sm">
              <i className="inline-block h-2 w-2 self-center rounded-sm" style={{ background: providerColor(row.provider) }} />
              <span>{providerName(row.provider)}</span>
              <span className="ml-auto font-mono-ui">{isCost ? money(row.cost) : formatTokenCount(row.tokens)}</span>
              <span className="w-44 text-right text-xs text-muted-foreground">
                {isCost
                  ? <>{formatShare(totals.cost > 0 ? row.cost / totals.cost : 0)} of cost · <span className="font-mono-ui">{formatTokenCount(row.tokens)}</span> tokens</>
                  : <>{formatShare(totals.tokens.processed > 0 ? row.tokens / totals.tokens.processed : 0)} of tokens · <span className="font-mono-ui">{formatCost(row.cost)}</span></>}
              </span>
            </div>
          ))}
        </div>
      </div>

      <UsageChart series={data.series} metric={metric} hourly={hourly} formatCost={formatCost} />

      <div className="grid grid-cols-2 gap-3 rounded-md border border-border bg-card p-3 @[768px]/usage:grid-cols-5" data-testid="usage-totals-strip">
        <Figure label="Processed">{formatTokenCount(totals.tokens.processed)}</Figure>
        <Figure label="Cached input">{formatTokenCount(totals.tokens.cacheRead)}</Figure>
        <Figure label="Uncached input">{formatTokenCount(totals.tokens.input + totals.tokens.cacheWrite)}</Figure>
        <Figure label="Output">{formatTokenCount(totals.tokens.output)}</Figure>
        <Figure label="Cache savings">{money(totals.cacheSavings)}</Figure>
      </div>

      <div className="grid grid-cols-1 gap-3 @[768px]/usage:grid-cols-2">
        <div className="flex flex-col gap-4 rounded-md border border-border bg-card p-3">
          <ShareBar title="Tokens by type" parts={tokenParts} format={formatTokenCount} />
          {isCost && <ShareBar title="Cost by type" parts={data.shares.cost.filter((part) => part.value > 0)} format={formatCost} />}
        </div>
        <div className="rounded-md border border-border bg-card p-3">
          <Heatmap
            days={data.heatmap.days}
            best={isCost ? data.heatmap.bestCostDate : data.heatmap.bestTokensDate}
            metric={metric}
            formatCost={formatCost}
          />
        </div>
      </div>

      <Breakdown
        data={data}
        metric={metric}
        hourly={hourly}
        breakdown={state.breakdown}
        focus={state.focus}
        onBreakdown={(next) => state.update({ breakdown: next, focus: null })}
        onModel={setModelOpen}
      />
      <RecentSessions sessions={data.sessions} />
      <OverdeckStats stats={data.stats} />
      {isCost && <ShareCard data={data} />}
      <BudgetReservationsSection />
      <MachinesSection />
      {modelOpen && data.models[modelOpen] && (
        <ModelDialog
          detail={data.models[modelOpen]}
          planShare={modelPlanShare(data.breakdowns.model, modelOpen)}
          onClose={() => setModelOpen(null)}
          onSetPrice={(model) => {
            setModelOpen(null);
            onOpenPrices(model);
          }}
        />
      )}
    </div>
  );
}
