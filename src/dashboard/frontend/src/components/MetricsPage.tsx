/**
 * Work → Analytics (PAN-7871): what today cost, which agents run, and the
 * delivery metrics. Every card and row is a link to what it names.
 *
 * It receives the shared project filter and search, which the delivery metrics
 * panel uses (PAN-6519); today's numbers are for all projects. `?spend=` shows
 * the spend without an issue that one row of "Top issues today" stands for.
 */

import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, DollarSign, TriangleAlert } from 'lucide-react';

import { issueTitlesByIdentifier } from '../lib/selectors/issueTitlesByIdentifier';
import { useDashboardStore } from '../lib/store';
import { useWorkSearch, workHrefWith } from '../lib/work/workRoute';
import { stuckRows } from './Agents/live/live-model';
import { useLiveAgentSections } from './Agents/live/useLiveAgentSections';
import { AppLink } from './analytics/AppLink';
import { BUCKET_NAMES, IssueRows, SpendList, SpenderRows, asBucket, type SpendBucket, type SpendIssue, type Spender } from './analytics/spendRows';
import { DeliveryMetricsPanel } from './DeliveryMetricsPanel';
import { RoleContextPanel } from './RoleContextPanel';
import { Money } from './shared/Money';

const REFRESH_MS = 30_000;
const COSTS_FAILED = "Today's costs could not be read. Overdeck tries again every 30 seconds.";

interface TodayCosts {
  dailyTotal: number;
  dayStart: string;
  timeZone: string;
  topAgents: Spender[];
  topIssues: SpendIssue[];
}

interface BucketCosts { bucket: SpendBucket; cost: number; rows: Spender[] }

async function fetchCosts<T>(query = ''): Promise<T> {
  const response = await fetch(`/api/metrics/costs${query}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

/** The day is that of the computer that runs Overdeck; the browser may be in another time zone. */
function sinceMidnight({ dayStart, timeZone }: TodayCosts): string {
  const start = new Date(dayStart);
  const browserMidnight = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  return start.getTime() === browserMidnight.getTime()
    ? 'Since midnight'
    : `Since midnight in ${timeZone}, on the computer that runs Overdeck`;
}

function Card({ href, icon, label, value, note }: { href: string; icon: ReactNode; label: string; value: ReactNode; note: string }) {
  return (
    <AppLink
      href={href}
      className="list-row flex flex-col gap-1 rounded-lg border border-border bg-card p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex items-center gap-2 text-[13px] text-muted-foreground">{icon}{label}</span>
      <span className="text-2xl font-medium tabular-nums text-foreground">{value}</span>
      <span className="text-[12px] text-muted-foreground">{note}</span>
    </AppLink>
  );
}

function BucketList({ bucket, search, titles }: { bucket: SpendBucket; search: string; titles: Record<string, string | undefined> }) {
  const { data, isError } = useQuery({
    queryKey: ['metrics-costs', bucket],
    queryFn: () => fetchCosts<BucketCosts>(`?bucket=${bucket}`),
    refetchInterval: REFRESH_MS,
  });
  const rows = data?.rows ?? [];
  return (
    <SpendList
      title={BUCKET_NAMES[bucket]}
      testId="analytics-bucket"
      count={rows.length}
      empty={data ? 'Nothing was spent here today.' : isError ? COSTS_FAILED : "Reading today's costs…"}
      aside={(
        <>
          {data && <Money usd={data.cost} className="text-[13px] tabular-nums text-signal-cost-foreground" />}
          <AppLink href={workHrefWith(search, { spend: null })} className="ml-auto text-[13px] text-muted-foreground underline underline-offset-2 hover:text-foreground">
            All spend today
          </AppLink>
          {rows.some((row) => row.kind === 'session') && (
            <p className="w-full pt-1 text-[12px] text-muted-foreground">
              Overdeck has no record of who started these sessions, so there is nothing to open.
            </p>
          )}
        </>
      )}
    >
      <SpenderRows rows={rows} search={search} titles={titles} inBucket />
    </SpendList>
  );
}

export function MetricsPage({ project = null, query = '' }: { project?: string | null; query?: string } = {}) {
  const search = useWorkSearch();
  const bucket = asBucket(new URLSearchParams(search).get('spend'));
  const titles = useDashboardStore((state) => issueTitlesByIdentifier(state.issuesRaw));
  const { data: costs, isError: costsFailed } = useQuery({
    queryKey: ['metrics-costs'],
    queryFn: () => fetchCosts<TodayCosts>(),
    refetchInterval: REFRESH_MS,
  });
  const agents = useLiveAgentSections();
  // The Agents page lists the same rows, so a card's number is what its link shows (D-4).
  const { live, needsYou, waiting } = agents.sections;
  const stuck = stuckRows(agents.sections).length;
  const agentsKnown = !agents.isLoading && !agents.isError;
  const agentsNote = agents.isError ? 'The agents could not be read.' : 'Reading the agents…';
  const noRows = costs ? 'Nothing was spent yet today.' : "Reading today's costs…";

  return (
    <div className="h-full overflow-auto p-4 md:p-6">
      <h2 className="display-lg mb-4 text-foreground">Analytics</h2>

      <div className="mb-4 grid grid-cols-1 gap-4 md:grid-cols-3">
        <Card
          href="/usage?metric=cost&period=today&hide="
          icon={<DollarSign aria-hidden className="h-4 w-4" />}
          label="Cost today"
          value={costs ? <Money usd={costs.dailyTotal} className="text-signal-cost-foreground" /> : '—'}
          note={costs ? sinceMidnight(costs) : costsFailed ? 'Could not be read.' : "Reading today's costs…"}
        />
        <Card
          href="/agents?show=live"
          icon={<Bot aria-hidden className="h-4 w-4" />}
          label="Live agents"
          value={agentsKnown ? live.length : '—'}
          note={agentsKnown ? `${needsYou.length} need you · ${waiting.length} waiting` : agentsNote}
        />
        <Card
          href="/agents?show=stuck"
          icon={<TriangleAlert aria-hidden className={`h-4 w-4 ${agentsKnown && stuck > 0 ? 'text-destructive' : ''}`} />}
          label="Stuck agents"
          value={agentsKnown ? stuck : '—'}
          note={agentsKnown ? 'Idle with work that is not pushed' : agentsNote}
        />
      </div>

      {costsFailed && !bucket && <p role="status" className="mb-4 text-[13px] text-muted-foreground">{COSTS_FAILED}</p>}

      <div className="mb-6">
        {bucket ? <BucketList key={bucket} bucket={bucket} search={search} titles={titles} /> : (costs || !costsFailed) && (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SpendList title="Top agents and conversations today" testId="analytics-top-agents" count={costs?.topAgents.length ?? 0} empty={noRows}>
              <SpenderRows rows={costs?.topAgents ?? []} search={search} titles={titles} />
            </SpendList>
            <SpendList title="Top issues today" testId="analytics-top-issues" count={costs?.topIssues.length ?? 0} empty={noRows}>
              <IssueRows rows={costs?.topIssues ?? []} search={search} titles={titles} />
            </SpendList>
          </div>
        )}
      </div>

      <RoleContextPanel />

      <DeliveryMetricsPanel project={project} query={query} />
    </div>
  );
}
