/**
 * NeedsYouSync (PAN-7177) — keeps the feeds behind "Needs you" current
 * without polling them. Mounted once per page, beside the app. Renders nothing.
 *
 * `useWatchedAnswers` reads `GET /api/needs-you/feeds` when something changed.
 * Each answer goes into the feed's own query key, where its readers already look.
 *
 * PAN-7283: a page that a person can see also asks for the one list, which the server
 * builds only then. An older server sends none; the page then builds it from its feeds.
 *
 * PAN-7795: it also decides when every source of the number has answered once (`useFirstAnswers`).
 */
import { useEffect, useState } from 'react';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NeedsYouListItem } from '@overdeck/contracts';
import { ACTIVITY_FEED_QUERY_KEY, loadActivityFeed } from '../lib/activityFeedLoad';
import { useConnectionState } from '../lib/connectionState';
import { type FirstAnswers, type IssueStateGaps, NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../lib/needsYouPush';
import { missingSources, NEEDS_YOU_FEEDS_QUERY_KEY } from '../lib/needsYouSources';
import { useAgentPendingInputGate } from '../lib/agentPendingInputGate';
import { useDashboardStore } from '../lib/store';
import { isTabVisible, useTabVisible } from '../lib/tabVisible';
import { useWatchedAnswers, type WatchedBody } from '../lib/useWatchedAnswers';
import { NEEDS_YOU_FEEDS, needsYouFeedData } from '../lib/watchedFeedKeys';

type NeedsYouBody = WatchedBody & { issueStateGaps?: Partial<IssueStateGaps>; list?: NeedsYouListItem[] };

function applyFeeds(client: QueryClient, { feeds, issueStateGaps, list }: NeedsYouBody): void {
  for (const [name, feed] of Object.entries(NEEDS_YOU_FEEDS)) {
    const data = needsYouFeedData(feed, feeds[name]);
    if (data === undefined) continue;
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

/** A source that is silent for this long is named, and what is known is shown without it. */
export const FIRST_ANSWERS_MS = 5_000;

/** The server's list may still come, or came and is not in use yet: `applyFeeds` writes it one render before `pushed`. */
function listOnItsWay(client: QueryClient): boolean {
  const state = client.getQueryState<NeedsYouBody>(NEEDS_YOU_FEEDS_QUERY_KEY);
  if (state?.data) return state.data.list !== undefined && !state.data.unanswered?.length;
  // Not `error`: a new try clears it.
  return !state?.errorUpdateCount;
}

function nextFirstAnswers(client: QueryClient, before: FirstAnswers, late: boolean): FirstAnswers | null {
  const { pushed, list } = useNeedsYouPush.getState();
  if (pushed && list !== null) return null;
  const missing = missingSources(client);
  const waitsForList = !late && listOnItsWay(client);
  if (missing.reading.length + missing.failed.length === 0) return waitsForList ? before : null;
  const reading = !late && before.state === 'reading' && (missing.reading.length > 0 || waitsForList);
  return reading ? before : { state: 'partial', ...missing };
}

/** PAN-7795: moves `firstAnswers` forward to null, which is final for the page's life; then nothing watches any more. */
function useFirstAnswers(client: QueryClient): void {
  useEffect(() => {
    if (useNeedsYouPush.getState().firstAnswers === null) return;
    let late = false;
    const ends: Array<() => void> = [];
    const stop = () => ends.splice(0).forEach((end) => end());
    const evaluate = () => {
      const before = useNeedsYouPush.getState().firstAnswers;
      const next = before && nextFirstAnswers(client, before, late);
      if (next === null) stop();
      if (JSON.stringify(next) !== JSON.stringify(before)) useNeedsYouPush.setState({ firstAnswers: next });
    };
    const timer = setTimeout(() => {
      late = true;
      evaluate();
    }, FIRST_ANSWERS_MS);
    ends.push(
      () => clearTimeout(timer),
      // Only `updated`: a query is added during a render, where no store may change.
      client.getQueryCache().subscribe(({ type }) => { if (type === 'updated') evaluate(); }),
      useAgentPendingInputGate.subscribe(evaluate),
      useNeedsYouPush.subscribe(evaluate),
    );
    evaluate();
    return stop;
  }, [client]);
}

export function NeedsYouSync() {
  const client = useQueryClient();
  useFirstAnswers(client);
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
