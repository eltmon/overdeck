/**
 * One issue's history (PAN-6732 FR-13): `GET /api/issues/:id/activity`, plus the agents' own status
 * notes from the live store as quiet "Agent status" lines (D-12). Shared by the expanded feed row and
 * the issue drawer. The request key carries the issue's newest feed row and Activity entry, so a
 * change to either reads the history again while the last answer stays on screen.
 */
import { useQuery } from '@tanstack/react-query';
import type { FeedTrailStep, IssueActivityResponse, IssueTimelineItem, MemoryObservation } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { useDashboardStore, type DashboardState } from '../../lib/store';

export interface TimelineEntry extends Omit<IssueTimelineItem, 'kind'> {
  readonly kind: IssueTimelineItem['kind'] | 'agent-status';
}

export interface IssueTimeline {
  readonly status: 'loading' | 'error' | 'ready';
  /** Newest first. */
  readonly entries: readonly TimelineEntry[];
  /** Oldest first. */
  readonly trail: readonly FeedTrailStep[];
  readonly retry: () => void;
}

const NO_OBSERVATIONS: readonly MemoryObservation[] = [];

async function fetchIssueActivity(issueId: string, signal: AbortSignal): Promise<IssueActivityResponse> {
  const res = await fetchWithTimeout(`/api/issues/${encodeURIComponent(issueId)}/activity`, { signal });
  if (!res.ok) throw new Error(`issue activity fetch failed: ${res.status}`);
  const body = (await res.json()) as Partial<IssueActivityResponse> | null;
  if (!Array.isArray(body?.items) || !Array.isArray(body.trail)) throw new Error('issue activity fetch: malformed body');
  return body as IssueActivityResponse;
}

/** Changes when the server has something new about this issue. */
function issueVersion(state: DashboardState, issueId: string): string {
  const row = state.activityFeedByKey[`issue:${issueId}`];
  const entry = (state.recentActivity as Array<{ id?: string; timestamp?: string; issueId?: string | null }>)
    .find((candidate) => candidate.issueId?.toUpperCase() === issueId);
  return [row?.at, row?.kind === 'issue' ? `${row.stage}:${row.summary}` : '', entry?.id, entry?.timestamp].join('|');
}

export function mergeTimeline(
  items: readonly IssueTimelineItem[],
  observations: readonly MemoryObservation[],
): TimelineEntry[] {
  const notes = observations
    .filter((observation) => observation.actionStatus !== null)
    .map((observation): TimelineEntry => ({
      id: `memory:${observation.id}`,
      at: observation.timestamp,
      kind: 'agent-status',
      stage: null,
      text: `Agent status: "${observation.summary}"`,
      details: null,
      level: 'info',
      source: 'memory',
      link: null,
    }));
  return [...items, ...notes].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1));
}

export function useIssueTimeline(issueIdArg: string | null): IssueTimeline {
  const issueId = issueIdArg?.toUpperCase() ?? '';
  const version = useDashboardStore((state) => (issueId ? issueVersion(state, issueId) : ''));
  const observations = useDashboardStore((state) => state.observationsByIssueId[issueId] ?? NO_OBSERVATIONS);
  const query = useQuery({
    queryKey: ['issue-activity', issueId, version],
    queryFn: ({ signal }) => fetchIssueActivity(issueId, signal),
    enabled: issueId !== '',
    placeholderData: (previous) => (previous?.issueId === issueId ? previous : undefined),
  });
  return {
    status: query.data ? 'ready' : query.isError ? 'error' : 'loading',
    entries: mergeTimeline(query.data?.items ?? [], observations),
    trail: query.data?.trail ?? [],
    retry: () => void query.refetch(),
  };
}
