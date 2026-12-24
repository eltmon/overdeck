/**
 * NeedsYouSync (PAN-7177) — keeps the feeds behind "Needs you" current
 * without polling them. Mounted once per page, beside the app. Renders nothing.
 *
 * It reads `GET /api/needs-you/feeds` when the event stream goes live (so also
 * after every reconnect), on each `needs_you.changed` event, when the tab is
 * shown, and every 60 s in a visible tab in case an event was lost. Each answer
 * goes into the feed's own query key, where its readers already look.
 */
import { useEffect } from 'react';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchWithTimeout } from '../lib/apiFetch';
import { AGENT_QUESTIONS_QUERY_KEY } from '../lib/agentQuestions';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from '../lib/backendRestartRecovery';
import { BUDGET_HOLDS_QUERY_KEY } from '../lib/budgetHolds';
import { useConnectionState } from '../lib/connectionState';
import { type IssueStateGaps, NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../lib/needsYouPush';
import { useDashboardStore } from '../lib/store';
import { USAGE_LIMIT_HOLD_QUERY_KEY } from '../lib/usageLimitHold';
import { MCP_OAUTH_APPROVALS_QUERY_KEY } from './Settings/anywhere/anywhereApi';
import { BOTS_ACCESS_REQUESTS_QUERY_KEY, BOTS_CONNECTOR_NOTICES_QUERY_KEY } from './Settings/anywhere/botsApi';

export const NEEDS_YOU_SAFETY_READ_MS = 60_000;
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

/** The last revision this page asked for. A read for any other reason asks for new answers. */
let askedRevision: number | null = null;

interface Answered { revision: number; /** Every feed that this page may read has a current answer. */ complete: boolean }

async function readFeeds(client: QueryClient, signal: AbortSignal): Promise<Answered> {
  const revision = useDashboardStore.getState().needsYouRevision;
  const query = revision === askedRevision ? '' : `?revision=${revision}`;
  const res = await fetchWithTimeout(`/api/needs-you/feeds${query}`, { signal });
  if (!res.ok) throw new Error(`GET /api/needs-you/feeds failed: ${res.status}`);
  const body = await res.json() as { revision?: unknown; feeds?: Record<string, unknown>; unanswered?: unknown[]; issueStateGaps?: Partial<IssueStateGaps> };
  if (typeof body?.revision !== 'number' || typeof body.feeds !== 'object' || body.feeds === null) {
    throw new Error('GET /api/needs-you/feeds: malformed body');
  }
  for (const [name, feed] of Object.entries(FEEDS)) {
    if (signal.aborted) break;
    if (!(name in body.feeds)) continue;
    const data = feed.pick(body.feeds[name]);
    if (feed.rows ? !Array.isArray(data) : typeof data !== 'object' || data === null) continue;
    // An answer of the feed's own route that is still under way is older than this one.
    void client.cancelQueries({ queryKey: feed.queryKey, exact: true });
    client.setQueryData(feed.queryKey, data);
  }
  askedRevision = revision;
  if (!signal.aborted) useNeedsYouPush.setState({ gaps: body.issueStateGaps ? { ...NO_ISSUE_STATE_GAPS, ...body.issueStateGaps } : NO_ISSUE_STATE_GAPS });
  return { revision: body.revision, complete: !body.unanswered?.length };
}

export function NeedsYouSync() {
  const client = useQueryClient();
  const streamLive = useConnectionState((state) => state.streamLive);
  const revision = useDashboardStore((state) => state.needsYouRevision);
  const { status, data } = useQuery({
    queryKey: NEEDS_YOU_FEEDS_QUERY_KEY,
    queryFn: ({ signal }) => readFeeds(client, signal),
    enabled: streamLive,
    refetchInterval: NEEDS_YOU_SAFETY_READ_MS,
    staleTime: 0,
    retry: false,
  });
  const answered = data?.revision ?? 0;
  useEffect(() => {
    // Runs after each answer too: an event during the first read cannot restart that read, whose answer may be older.
    if (revision !== null && revision > answered) void client.invalidateQueries({ queryKey: NEEDS_YOU_FEEDS_QUERY_KEY, exact: true });
  }, [client, revision, answered]);
  const pushed = streamLive && status === 'success' && data.complete;
  useEffect(() => {
    useNeedsYouPush.setState({ pushed });
    return () => useNeedsYouPush.setState({ pushed: false });
  }, [pushed]);
  return null;
}
