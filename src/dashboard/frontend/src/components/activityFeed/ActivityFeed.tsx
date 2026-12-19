/**
 * ActivityFeed — what a person needs to know, one row per issue (PAN-6732). The /activity Feed
 * segment and the right-column drawer both mount it.
 *
 * The rows are folded on the server (`GET /api/activity/feed`, then `activity.feed_row` events) and
 * kept flat in the store; `composeFeed` groups them here because sections depend on the time and the
 * selected project. Conversations and gauntlet runs are derived in the client (D-12). Needs you is
 * never filtered by project; the sections below follow the selected project.
 */
import { useQuery } from '@tanstack/react-query';
import { ACTIVITY_FEED_WINDOW_MS, composeFeed, type ActivityFeedResponse, type FeedGroupRow, type FeedIssueRow } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
import { useDashboardStore } from '../../lib/store';
import { useDecisions } from '../../lib/useDecisions';
import { useSharedTick } from '../../lib/useSharedTick';
import { isRealProjectKey } from '../CommandDeck/projectsData';
import { useProjectScope } from '../frame/deck/useProjectScope';
import { openPath } from '../home/advanced/homeLinks';
import { ConversationFeedCard } from '../sessionFeed/ConversationFeedCard';
import { GauntletRunFeedCard } from '../sessionFeed/GauntletRunFeedCard';
import type { ConversationSessionFeedEntry, GauntletRunSessionFeedEntry } from '../sessionFeed/types';
import { useConversationFeed } from '../sessionFeed/useConversationFeed';
import { FeedButton } from './FeedRow';
import { FeedSectionList } from './FeedSection';
import { feedSection, type FeedSection } from './feedText';
import { GroupFeedRow } from './GroupFeedRow';
import { IssueFeedRow } from './IssueFeedRow';
import { needsYouItems } from './needsYou';
import { NeedsYouSection } from './NeedsYouSection';
import { SystemFeedRow } from './SystemFeedRow';

const TICK_MS = 15_000;
const SECTIONS: readonly FeedSection[] = ['Last hour', 'Earlier today', 'Before today'];

type ClientRow = ConversationSessionFeedEntry | GauntletRunSessionFeedEntry;
type TimedRow = { readonly key: string; readonly at: string } & (
  | { readonly row: FeedIssueRow | FeedGroupRow; readonly client?: undefined }
  | { readonly client: ClientRow; readonly row?: undefined }
);

/** EventRouter loads the feed with the snapshot; this covers a page whose live connection is down. */
async function loadFeed(signal: AbortSignal): Promise<true> {
  const before = useDashboardStore.getState().activityFeedByKey;
  const res = await fetchWithTimeout('/api/activity/feed', { signal });
  if (!res.ok) throw new Error(`activity feed fetch failed: ${res.status}`);
  const body = (await res.json()) as Partial<ActivityFeedResponse> | null;
  if (!Array.isArray(body?.rows)) throw new Error('activity feed fetch: malformed body');
  useDashboardStore.getState().seedActivityFeed(body.rows, before);
  return true;
}

function showsClientRow(entry: ClientRow, now: number): boolean {
  return now - Date.parse(entry.timestamp) <= ACTIVITY_FEED_WINDOW_MS || (entry.kind === 'gauntlet_run' && entry.anyAlive);
}

function TimedFeedRow({ item, now }: { item: TimedRow; now: Date }) {
  if (item.row) return item.row.kind === 'group' ? <GroupFeedRow group={item.row} now={now} /> : <IssueFeedRow row={item.row} now={now} />;
  const entry = item.client;
  if (entry.kind === 'conversation') {
    return <ConversationFeedCard entry={entry} now={now} onSelect={() => openPath(`/conv/${encodeURIComponent(entry.conversationName)}`)} />;
  }
  const target = entry.orchestratorName ?? entry.lanes[0]?.name;
  return <GauntletRunFeedCard entry={entry} now={now} onSelect={() => { if (target) openPath(`/conv/${encodeURIComponent(target)}`); }} />;
}

export function ActivityFeed({ selectedProjectKey }: { selectedProjectKey: string | null }) {
  const now = useSharedTick(TICK_MS);
  const rowsByKey = useDashboardStore((state) => state.activityFeedByKey);
  const permissions = useDashboardStore((state) => state.channelPermissionRequestsById);
  const decisions = useDecisions();
  const counted = useNeedsYouItems();
  const { entries } = useConversationFeed();
  // No project and the All projects deck both show every project (PAN-5343 H-D17).
  const scoped = isRealProjectKey(selectedProjectKey);
  const scope = useProjectScope(scoped ? selectedProjectKey : null);
  // The deck knows a project by its name; a feed row carries the registry key.
  const projectKey = scoped ? scope.selectedRegisteredProject?.key ?? selectedProjectKey : null;

  const rows = Object.values(rowsByKey);
  const load = useQuery({
    queryKey: ['activity-feed'],
    queryFn: ({ signal }) => loadFeed(signal),
    enabled: rows.length === 0,
    staleTime: Infinity,
  });

  const feed = composeFeed(rows, { now: now.getTime(), projectKey });
  const pinned = projectKey === null ? feed.needsYou : composeFeed(rows, { now: now.getTime() }).needsYou;
  const needsYou = needsYouItems(decisions, pinned, permissions, counted);

  const inScope = (entry: ClientRow) => !scoped || (entry.kind === 'conversation'
    ? scope.projectConvIdSet.has(entry.conversationId)
    : entry.laneConversationIds.some((id) => scope.projectConvIdSet.has(id)));
  const timed: TimedRow[] = [
    ...feed.rows.map((row) => ({ key: row.key, at: row.at, row })),
    ...entries.filter((entry) => showsClientRow(entry, now.getTime()) && inScope(entry)).map((client) => ({ key: client.id, at: client.timestamp, client })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  const empty = needsYou.length === 0 && timed.length === 0 && feed.system.length === 0;

  return (
    <div data-testid="activity-feed" className="@container">
      <div className="flex flex-col gap-[22px]">
        <NeedsYouSection items={needsYou} now={now} />
        {SECTIONS.map((section) => {
          const items = timed.filter((item) => feedSection(item.at, now) === section);
          return (
            <FeedSectionList key={section} title={section} count={items.length} testId={section.toLowerCase().replaceAll(' ', '-')}>
              {items.map((item) => <li key={item.key}><TimedFeedRow item={item} now={now} /></li>)}
            </FeedSectionList>
          );
        })}
        <FeedSectionList title="System" count={feed.system.length} testId="system">
          {feed.system.map((row) => <li key={row.key}><SystemFeedRow row={row} now={now} /></li>)}
        </FeedSectionList>
        {rows.length === 0 && load.isPending && <FeedSkeleton />}
        {rows.length === 0 && load.isError && (
          <div role="alert" className="flex flex-col items-start gap-2 rounded-lg border border-border bg-card p-3 text-[12px] text-body-foreground">
            The activity feed could not be loaded.
            <FeedButton onClick={() => void load.refetch()}>Try again</FeedButton>
          </div>
        )}
        {empty && (rows.length > 0 || load.isSuccess) && (
          <p data-testid="activity-feed-empty" className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-[12px] text-muted-foreground">
            {scoped
              ? 'Nothing happened in this project in the last 24 hours.'
              : 'Nothing happened in the last 24 hours. Issues appear here when they are planned, reviewed or merged.'}
          </p>
        )}
      </div>
    </div>
  );
}

function FeedSkeleton() {
  return (
    <div role="status" aria-label="Loading activity" data-testid="activity-feed-loading" className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex animate-pulse flex-col gap-2 p-3 motion-reduce:animate-none">
          <div className="h-3 w-2/3 rounded bg-accent" />
          <div className="h-2.5 w-1/3 rounded bg-accent" />
        </div>
      ))}
    </div>
  );
}
