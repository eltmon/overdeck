/**
 * The Usage page breakdown (PAN-6056 WI-20, mockup `usage.js` breakdown):
 * tabs Model | Project | Issue | Day (Hour for today and 24h). Honors the URL's
 * `breakdown` and `focus`: the tab is preselected and the focused row is
 * scrolled into view and highlighted. Issue ids open the issue; model rows
 * open the model dialog; calls to the advisor model are rows of their own.
 * Cost cells carry the PLAN badge. A day whose cost is a lower bound shows ≥.
 */
import { useEffect, useRef } from 'react';

import { useMoneyFormat } from '../../../lib/displayCurrency';
import { selectIssues, useDashboardStore } from '../../../lib/store';
import { IssueOpener } from '../../issue-link/IssueOpener';
import { ViewToggle } from '../../shared/ViewToggle';
import { bucketLabel, formatShare, formatTokenCount, providerColor, providerName, unknownCacheWriteText } from '../format';
import type { UsageBreakdown, UsageSpendAnswer } from '../usageTypes';
import { PlanCost } from './PlanBadge';

export interface BreakdownProps {
  data: UsageSpendAnswer;
  metric: 'cost' | 'tokens';
  hourly: boolean;
  breakdown: UsageBreakdown;
  focus: string | null;
  onBreakdown: (next: UsageBreakdown) => void;
  onModel?: (model: string) => void;
}

const HEAD = 'flex items-center gap-2 border-b border-border px-2 py-1.5 text-xs text-muted-foreground';
const ROW = 'list-row flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm';
/** PAN-7112: a cell a narrow page leaves out, so that the name and the main figure stay readable. */
const WIDE = 'hidden @[640px]/usage:block';
/** A cell with a line of its own under the row in a narrow page, and in its column from 640 px. */
const OWN_LINE = 'order-last basis-full @[640px]/usage:order-none @[640px]/usage:flex-1';

function useIssueTitles(): Map<string, string> {
  const issues = useDashboardStore(selectIssues) as Array<Record<string, unknown>>;
  const titles = new Map<string, string>();
  for (const issue of issues) {
    const id = typeof issue['identifier'] === 'string' ? issue['identifier'].toUpperCase() : null;
    if (id && typeof issue['title'] === 'string') titles.set(id, issue['title']);
  }
  return titles;
}

export function Breakdown({ data, metric, hourly, breakdown, focus, onBreakdown, onModel }: BreakdownProps) {
  const { formatCost } = useMoneyFormat();
  const titles = useIssueTitles();
  const focused = useRef<HTMLElement | null>(null);
  const isCost = metric === 'cost';
  const value = (cost: number, tokens: number) => (isCost ? formatCost(cost) : formatTokenCount(tokens));
  const isFocus = (key: string, aliases: readonly string[] = []) =>
    focus !== null && [key, ...aliases].some((candidate) => candidate.toLowerCase() === focus.toLowerCase());
  const rowClass = (key: string, aliases?: readonly string[]) => `${ROW} ${isFocus(key, aliases) ? 'bg-accent' : ''}`;
  const focusRef = (key: string, aliases?: readonly string[]) => (element: HTMLElement | null) => {
    if (isFocus(key, aliases)) focused.current = element;
  };

  useEffect(() => {
    focused.current?.scrollIntoView?.({ block: 'center' });
  }, [focus, breakdown]);

  const tabs = [
    { id: 'model' as const, label: 'Model' },
    { id: 'project' as const, label: 'Project' },
    { id: 'issue' as const, label: 'Issue' },
    { id: 'bucket' as const, label: hourly ? 'Hour' : 'Day' },
  ];

  const models = data.breakdowns.model;
  const top = Math.max(...models.map((row) => (isCost ? row.cost : row.tokens)), 0);
  const unattributedShare = data.breakdowns.issue.filter((row) => row.key === 'UNATTRIBUTED').reduce((sum, row) => sum + row.share, 0);
  const providers = data.providers.filter((provider) => data.breakdowns.bucket.some((bucket) => bucket.byProvider[provider]));

  return (
    <section className="rounded-md border border-border bg-card" data-testid="usage-breakdown">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <h2 className="text-sm font-medium">Breakdown</h2>
        <ViewToggle ariaLabel="Breakdown" options={tabs} value={breakdown} onChange={onBreakdown} />
      </div>

      {breakdown === 'model' && (
        <div>
          <div className={HEAD}>
            <span className="w-8">#</span><span className="flex-1">Model</span>
            <span className="w-32 text-right">{isCost ? 'Cost' : 'Tokens'}</span><span className={`${WIDE} w-16 text-right`}>Share</span>
            <span className={`${WIDE} w-24 text-right`}>{isCost ? 'Tokens' : 'Cost'}</span>
          </div>
          {models.map((row) => (
            <button key={`${row.model}-${row.advisor}`} type="button" ref={focusRef(row.model)} data-focused={isFocus(row.model) || undefined}
              data-testid={`breakdown-model-${row.model}${row.advisor ? '-advisor' : ''}`} className={rowClass(row.model)} onClick={() => onModel?.(row.model)}>
              <span className="w-8 font-mono-ui text-muted-foreground">{row.rank}</span>
              <span className="flex flex-1 items-center gap-2 truncate">
                <span className="truncate font-mono-ui">{row.model}</span>
                {row.advisor && <span className="text-[11px] text-muted-foreground">advisor</span>}
                {row.inferred && <span className="text-[11px] text-muted-foreground">inferred</span>}
                <i className={`${WIDE} h-1.5 rounded-sm`} style={{ width: `${top > 0 ? ((isCost ? row.cost : row.tokens) / top) * 120 : 0}px`, background: providerColor(row.provider) }} />
              </span>
              <span className="w-32 text-right font-mono-ui">
                {isCost ? <PlanCost planShare={row.planShare}>{formatCost(row.cost)}</PlanCost> : formatTokenCount(row.tokens)}
                {row.unpriced && <span className="text-muted-foreground" title={`${formatTokenCount(row.unpricedTokens)} tokens have no known price`}>*</span>}
              </span>
              <span className={`${WIDE} w-16 text-right font-mono-ui text-muted-foreground`}>{formatShare(isCost ? row.share : data.totals.tokens.processed > 0 ? row.tokens / data.totals.tokens.processed : 0)}</span>
              <span className={`${WIDE} w-24 text-right font-mono-ui text-muted-foreground`}>{isCost ? formatTokenCount(row.tokens) : formatCost(row.cost)}</span>
            </button>
          ))}
        </div>
      )}

      {breakdown === 'project' && (
        <div>
          <div className={HEAD}>
            <span className="flex-1">Project</span><span className="w-32 text-right">{isCost ? 'Cost' : 'Tokens'}</span>
            <span className={`${WIDE} w-16 text-right`}>Share</span><span className={`${WIDE} w-28 text-right`}>This week</span>
          </div>
          {data.breakdowns.project.map((row) => (
            <div key={row.project} ref={focusRef(row.project, row.prefixes)} data-focused={isFocus(row.project, row.prefixes) || undefined}
              data-testid={`breakdown-project-${row.project}`} className={rowClass(row.project, row.prefixes)}>
              <span className="min-w-0 flex-1 truncate font-mono-ui" title={row.project}>{row.project}</span>
              <span className="w-32 text-right font-mono-ui">
                {isCost ? <PlanCost planShare={row.planShare}>{formatCost(row.cost)}</PlanCost> : formatTokenCount(row.tokens)}
              </span>
              <span className={`${WIDE} w-16 text-right font-mono-ui text-muted-foreground`}>{formatShare(row.share)}</span>
              <span className={`${WIDE} w-28 text-right font-mono-ui`}>{formatCost(row.weekCost)}</span>
            </div>
          ))}
          <div className={`${WIDE} px-2 py-1.5 text-xs text-muted-foreground`}>"This week" is the same figure as Project home "Spend this week".</div>
        </div>
      )}

      {breakdown === 'issue' && (
        <div>
          <div className={HEAD}>
            <span className="w-28">Issue</span><span className={`${WIDE} flex-1`}>Title</span><span className={`${WIDE} w-28`}>Project</span>
            <span className="ml-auto w-32 text-right">{isCost ? 'Cost' : 'Tokens'}</span>
          </div>
          {data.breakdowns.issue.map((row) => {
            const title = row.kind === 'issue' ? titles.get(row.key.toUpperCase()) ?? '' : '';
            return (
              <div key={row.key} ref={focusRef(row.key)} data-focused={isFocus(row.key) || undefined}
                data-testid={`breakdown-issue-${row.key}`} className={`${rowClass(row.key)} flex-wrap @[640px]/usage:flex-nowrap`}>
                <span className="w-28">
                  {row.kind === 'issue'
                    ? <IssueOpener issueId={row.key} className="font-mono-ui" />
                    : <span className="text-muted-foreground">{row.label}</span>}
                </span>
                <span className={`${title ? '' : WIDE} ${OWN_LINE} truncate`}>{title && <IssueOpener issueId={row.key} title={title} className="max-w-full truncate align-bottom">{title}</IssueOpener>}</span>
                <span className={`${WIDE} w-28 font-mono-ui text-muted-foreground`}>{row.project ?? ''}</span>
                <span className="ml-auto w-32 text-right font-mono-ui">
                  {isCost ? <PlanCost planShare={row.planShare}>{formatCost(row.cost)}</PlanCost> : formatTokenCount(row.tokens)}
                </span>
              </div>
            );
          })}
          <div className="px-2 py-1.5 text-xs text-muted-foreground">
            From Overdeck's per-issue cost events, the same events as each issue's Costs tab. Spend not linked to an issue or a conversation falls under "Unattributed" (<span className="font-mono-ui">{formatShare(unattributedShare)}</span>).
          </div>
        </div>
      )}

      {breakdown === 'bucket' && (
        <div>
          <div className={HEAD}>
            <span className="w-28">{hourly ? 'Hour' : 'Day'}</span>
            {providers.map((provider) => <span key={provider} className={`${WIDE} min-w-0 flex-1 truncate text-right`}>{providerName(provider)}</span>)}
            <span className="ml-auto w-28 text-right">Total</span>
          </div>
          {data.breakdowns.bucket.slice(0, 10).map((bucket) => (
            <div key={bucket.start} className={ROW}>
              <span className="w-28">{bucketLabel(bucket.start, hourly)}</span>
              {providers.map((provider) => (
                <span key={provider} className={`${WIDE} min-w-0 flex-1 truncate text-right font-mono-ui`}>
                  {value(bucket.byProvider[provider]?.cost ?? 0, bucket.byProvider[provider]?.tokens ?? 0)}
                </span>
              ))}
              <span
                className="ml-auto w-28 text-right font-mono-ui font-medium"
                title={isCost && bucket.total.unknownCacheWrite > 0 ? unknownCacheWriteText(bucket.total.unknownCacheWrite) : undefined}
              >
                {isCost && bucket.total.unknownCacheWrite > 0 && '≥ '}{value(bucket.total.cost, bucket.total.tokens)}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
