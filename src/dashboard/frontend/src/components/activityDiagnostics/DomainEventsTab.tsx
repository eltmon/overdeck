/** Diagnostics → Domain events (PAN-6732): the `activity.detailed` stream. */
import { useQuery } from '@tanstack/react-query';
import { useDashboardStore } from '../../lib/store';
import { ActivityLogRows } from './ActivityLogRows';
import { DiagnosticsLoading, DiagnosticsNote } from './DiagnosticsList';
import { mergeActivitiesById, toLogRows, type ActivityEntry } from './activityLogModel';

async function fetchDetailedActivityREST(): Promise<ActivityEntry[]> {
  const res = await fetch('/api/activity/detailed');
  if (!res.ok) throw new Error('Failed to fetch detailed activity');
  return res.json() as Promise<ActivityEntry[]>;
}

export function DomainEventsTab() {
  const detailedActivity = useDashboardStore((s) => s.detailedActivity) as unknown as ActivityEntry[];
  const { data: stored = [], isLoading } = useQuery({
    queryKey: ['activity-detailed'],
    queryFn: fetchDetailedActivityREST,
    refetchInterval: 15_000,
    staleTime: 5_000,
  });
  const rows = toLogRows(mergeActivitiesById(stored, detailedActivity ?? []));

  if (isLoading && rows.length === 0) return <DiagnosticsLoading />;
  return (
    <>
      <DiagnosticsNote>
        Derived domain events (agent status, enrichment, workspace and planning sync). In memory only: the last 200 since the dashboard started.
      </DiagnosticsNote>
      <ActivityLogRows rows={rows} emptyHint="Domain events since the dashboard started will appear here" />
    </>
  );
}
