/**
 * NeedsYouSync (PAN-7177) — keeps the feeds behind "Needs you" current
 * without polling them. Mounted once per page, beside the app. Renders nothing.
 *
 * `useWatchedAnswers` reads `GET /api/needs-you/feeds` when something changed.
 * Each answer goes into the feed's own query key, where its readers already look.
 *
 * PAN-7283: a page that a person can see also asks for the one list, which the server
 * builds only then. An older server sends none; the page then builds it from its feeds.
 */
import { useEffect, useState } from 'react';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NeedsYouListItem } from '@overdeck/contracts';
import { ACTIVITY_FEED_QUERY_KEY, loadActivityFeed } from '../lib/activityFeedLoad';
import { AGENT_QUESTIONS_QUERY_KEY } from '../lib/agentQuestions';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from '../lib/backendRestartRecovery';
import { BUDGET_HOLDS_QUERY_KEY } from '../lib/budgetHolds';
import { useConnectionState } from '../lib/connectionState';
import { type IssueStateGaps, NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../lib/needsYouPush';
import { useDashboardStore } from '../lib/store';
import { isTabVisible, useTabVisible } from '../lib/tabVisible';
import { USAGE_LIMIT_HOLD_QUERY_KEY } from '../lib/usageLimitHold';
import { useWatchedAnswers, type WatchedBody } from '../lib/useWatchedAnswers';
import { MCP_OAUTH_APPROVALS_QUERY_KEY } from './Settings/anywhere/anywhereApi';
import { BOTS_ACCESS_REQUESTS_QUERY_KEY, BOTS_CONNECTOR_NOTICES_QUERY_KEY } from './Settings/anywhere/botsApi';

export const NEEDS_YOU_FEEDS_QUERY_KEY = ['needs-you-feeds'] as const;

const rowsIn = (field: string) => (body: unknown): unknown => (body as Record<string, unknown> | null)?.[field];
const whole = (body: unknown): unknown => body;

/** Each feed: its query key, and what its readers keep of the route's body. */
const FEEDS: Record<string, { queryKey: readonly string[]; pick: (body: unknown) => unknown; rows: boolean }> = {
  pendingInput: { queryKey: ['conv-ask-user-question'], pick: whole, rows: true },
  agentRequests: { queryKey: ['agent-requests'], pick: rowsIn('requests'), rows: true },
  questions: { queryKey: AGENT_QUESTIONS_QUERY_KEY, pick: whole, rows: false },
  mcpSignIns: { queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY, pick: rowsIn('approvals'), rows: true },
  connectorRequests: { queryKey: BOTS_ACCESS_REQUESTS_QUERY_KEY, pick: rowsIn('requests'), rows: true },
  connectorNotices: { queryKey: BOTS_CONNECTOR_NOTICES_QUERY_KEY, pick: rowsIn('notices'), rows: true },
  budgetHolds: { queryKey: BUDGET_HOLDS_QUERY_KEY, pick: rowsIn('holds'), rows: true },
  usageLimitHold: { queryKey: USAGE_LIMIT_HOLD_QUERY_KEY, pick: whole, rows: false },
  backendRestart: { queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY, pick: whole, rows: false },
  fleet: { queryKey: ['fleet-needs-you'], pick: whole, rows: false },
};

type NeedsYouBody = WatchedBody & { issueStateGaps?: Partial<IssueStateGaps>; list?: NeedsYouListItem[] };

function applyFeeds(client: QueryClient, { feeds, issueStateGaps, list }: NeedsYouBody): void {
  for (const [name, feed] of Object.entries(FEEDS)) {
    if (!(name in feeds)) continue;
    const data = feed.pick(feeds[name]);
    if (feed.rows ? !Array.isArray(data) : typeof data !== 'object' || data === null) continue;
    // An answer of the feed's own route that is still under way is older than this one.
    void client.cancelQueries({ queryKey: feed.queryKey, exact: true });
    client.setQueryData(feed.queryKey, data);
  }
  // PAN-7255: the projects whose issue states the server does not know yet; none when it names none.
  useNeedsYouPush.setState({
    gaps: { ...NO_ISSUE_STATE_GAPS, ...issueStateGaps },
    // An answer that was asked for before a break and comes after it is from before the break, too.
    list: Array.isArray(list) && isTabVisible() && useConnectionState.getState().streamLive ? { items: list, at: Date.now() } : null,
  });
}

/** Whether the last read that began asked for the list. */
let readAsksForList = false;
const listWhenVisible = (): Record<string, string> => {
  readAsksForList = isTabVisible();
  return readAsksForList ? { list: '1' } : {};
};

/** Cancels a read that is under way and starts it again. Without the stream nothing reads now; the page reads when it is back. */
function restartRead(client: QueryClient): void {
  const query = { queryKey: NEEDS_YOU_FEEDS_QUERY_KEY, exact: true };
  if (client.getQueryState(NEEDS_YOU_FEEDS_QUERY_KEY)?.fetchStatus !== 'fetching') return;
  void client.cancelQueries(query).then(() => client.invalidateQueries(query));
}

/**
 * The server tells this page about a change of the list only while the stream is live and the tab is
 * shown. A list from before a break in either can lack a question that came meanwhile, so it goes at
 * the break, and the page builds its own until the next answer. A read that is under way at the break
 * would bring such a list after it, so it starts again (PAN-7318). So does one that began in the hidden
 * tab, without the list, when the tab is shown.
 */
function useListEndsWithItsNews(client: QueryClient): void {
  const streamLive = useConnectionState((state) => state.streamLive);
  const visible = useTabVisible();
  const hearsChanges = streamLive && visible;
  useEffect(() => {
    if (!hearsChanges) return;
    if (!readAsksForList) restartRead(client);
    return () => {
      useNeedsYouPush.setState({ list: null });
      restartRead(client);
    };
  }, [client, hearsChanges]);
}

/** Longer than a page needs to connect, so that a normal start sends no extra request. */
export const STREAM_DOWN_MS = 5_000;
const ACTIVITY_FEED_POLL_MS = 30_000;

/**
 * PAN-7283: the Activity rows that need a person count on every page, not only on Activity. They
 * arrive with the event stream; while it is down, this page reads them itself, like the other feeds.
 */
function useActivityRowsWhileStreamIsDown(): void {
  const streamLive = useConnectionState((state) => state.streamLive);
  const [down, setDown] = useState(false);
  useEffect(() => {
    if (streamLive) return;
    const timer = setTimeout(() => setDown(true), STREAM_DOWN_MS);
    return () => {
      clearTimeout(timer);
      setDown(false);
    };
  }, [streamLive]);
  useQuery({
    queryKey: ACTIVITY_FEED_QUERY_KEY,
    queryFn: ({ signal }) => loadActivityFeed(signal),
    enabled: down,
    refetchInterval: ACTIVITY_FEED_POLL_MS,
    retry: false,
  });
}

export function NeedsYouSync() {
  const client = useQueryClient();
  useActivityRowsWhileStreamIsDown();
  useListEndsWithItsNews(client);
  const answer = useWatchedAnswers({
    path: '/api/needs-you/feeds',
    params: listWhenVisible,
    queryKey: NEEDS_YOU_FEEDS_QUERY_KEY,
    revision: useDashboardStore((state) => state.needsYouRevision),
    apply: (body) => applyFeeds(client, body),
  });
  // Every feed that this page may read has a current answer.
  const pushed = answer !== null && !answer.unanswered?.length;
  useEffect(() => {
    useNeedsYouPush.setState({ pushed });
    return () => useNeedsYouPush.setState({ pushed: false });
  }, [pushed]);
  return null;
}
