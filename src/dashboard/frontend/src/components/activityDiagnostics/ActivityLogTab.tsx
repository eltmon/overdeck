/**
 * Diagnostics → Activity log (PAN-6732 FR-12): every Activity row of every
 * audience. The store holds the live rows (news in `recentActivity`, the rest
 * in `diagnosticActivity`); REST supplies the older stored ones.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNow } from '../../hooks/useNow';
import { useDashboardStore } from '../../lib/store';
import { ActivityLogRows } from './ActivityLogRows';
import { DiagnosticsLoading, DiagnosticsNote } from './DiagnosticsList';
import { countRecentFamilies, mergeActivitiesById, toLogRows, type ActivityEntry, type ActivityFamily, type ActivityFamilyCount } from './activityLogModel';

const ACTIVITY_LOG_LIMIT = 1000;
const TOP_FAMILIES = 8;

async function fetchActivityREST(): Promise<ActivityEntry[]> {
  const res = await fetch(`/api/activity?limit=${ACTIVITY_LOG_LIMIT}`);
  if (!res.ok) throw new Error('Failed to fetch activity');
  return res.json() as Promise<ActivityEntry[]>;
}

async function fetchGitActivity(): Promise<ActivityEntry[]> {
  const res = await fetch('/api/git-activity');
  if (!res.ok) return [];
  return res.json() as Promise<ActivityEntry[]>;
}

function FamilyCounters({ families, selected, onSelect }: {
  families: ActivityFamilyCount[];
  selected: ActivityFamily | null;
  onSelect: (family: ActivityFamily | null) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? families : families.slice(0, TOP_FAMILIES);
  // The selected counter stays while it filters the list, or there would be nothing to click to clear it.
  const counters = selected && !shown.some((family) => family.key === selected.key)
    ? [...shown, families.find((family) => family.key === selected.key) ?? { ...selected, count: 0 }]
    : shown;
  if (counters.length === 0) return null;
  return (
    <div className="mb-3.5">
      <div
        role="group"
        aria-label="Rows in the last hour, by kind"
        className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-1 @[561px]:grid-cols-[repeat(auto-fill,minmax(230px,1fr))] @[561px]:gap-1.5"
      >
        {counters.map((family) => {
          const pressed = family.key === selected?.key;
          return (
            <button
              key={family.key}
              type="button"
              aria-pressed={pressed}
              title={`${family.source}: ${family.label}`}
              onClick={() => onSelect(pressed ? null : family)}
              className={`flex min-w-0 items-baseline justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs ${
                pressed ? 'border-muted-foreground bg-accent' : 'border-border bg-card hover:bg-accent'
              }`}
            >
              <span className="truncate text-muted-foreground">{family.label}</span>
              <span className="font-mono-ui tabular-nums text-body-foreground">{family.count}</span>
            </button>
          );
        })}
      </div>
      {families.length > TOP_FAMILIES && (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
          className="mt-1.5 px-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {showAll ? 'Show fewer' : `Show all ${families.length}`}
        </button>
      )}
    </div>
  );
}

export function ActivityLogTab() {
  const recentActivity = useDashboardStore((s) => s.recentActivity) as unknown as ActivityEntry[];
  const diagnosticActivity = useDashboardStore((s) => s.diagnosticActivity) as unknown as ActivityEntry[];
  const now = useNow(60_000);
  const [family, setFamily] = useState<ActivityFamily | null>(null);

  const { data: stored = [], isLoading, isError } = useQuery({
    queryKey: ['activity-log', ACTIVITY_LOG_LIMIT],
    queryFn: fetchActivityREST,
    refetchInterval: 60_000,
    staleTime: 5_000,
  });
  const { data: git = [] } = useQuery({
    queryKey: ['git-activity'],
    queryFn: fetchGitActivity,
    refetchInterval: 15_000,
    staleTime: 5_000,
  });

  const rows = toLogRows(mergeActivitiesById(stored, git, diagnosticActivity ?? [], recentActivity ?? []));
  const families = countRecentFamilies(rows, now.getTime());
  const lastHour = families.reduce((total, { count }) => total + count, 0);

  if (isLoading && rows.length === 0) return <DiagnosticsLoading />;
  return (
    <>
      <DiagnosticsNote>
        Every Activity row, including the ones the feed leaves out: phase timings, request logs, retries and housekeeping.{' '}
        {lastHour.toLocaleString()} {lastHour === 1 ? 'row' : 'rows'} in the last hour. Kept 7 days; the newest {ACTIVITY_LOG_LIMIT.toLocaleString()} load here.
        {isError && ' Stored rows could not be loaded, so only live rows show.'}
      </DiagnosticsNote>
      <FamilyCounters families={families} selected={family} onSelect={setFamily} />
      <ActivityLogRows rows={rows} familyKey={family?.key ?? null} emptyHint="Agent events and restarts will appear here" />
    </>
  );
}
