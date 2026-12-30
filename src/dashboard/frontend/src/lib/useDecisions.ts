/**
 * useDecisions — the one enumeration of everything waiting on the operator.
 *
 * Decisions live in two domains that never met. Agents (and their permission
 * requests) arrive through the event store into the Zustand read model.
 * Conversations arrive over REST from `/api/conversations/pending-input`, and
 * until now only `usePendingInputDialogs` consumed them — to feed the modal and
 * nothing else. `selectPendingInputSubjects` reads `agentsById` alone, so the
 * "Needs you" list could not see a conversation, and neither could anything
 * built on it. The conversation domain is genuinely separate (conversations are
 * not rows in the agents table — verified: no live `conv-*` session appears in
 * listRunningAgents), so the join has to happen here, above both doors.
 *
 * Everything that shows the operator a decision reads this hook, so a question
 * cannot be visible in one surface and missing from another.
 */
import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  agentRequestAskers,
  agentRequestDecisions,
  type AgentRequestRow,
  type ConversationPendingInputRow,
  conversationPendingInputSubjects,
  feedDecisions,
  type FleetNeedsYou,
  type FleetNeedsYouMachine,
  type NeedsYouDecision,
  paneChoiceKind,
  subjectDecision,
  subjectsBesideHold,
  type UnreachableMachineRow,
} from '@overdeck/contracts';
import {
  useDashboardStore,
  selectIssues,
  selectPendingInputSubjects,
  selectPlanUsage,
  type PendingInputSubject,
} from './store';
import { fetchWithTimeout } from './apiFetch';
import { useNeedsYouPolling } from './needsYouPush';
import { usePageStatusPolling } from './pageStatusPush';
import { useConnectionPhase, useConnectionState } from './connectionState';
import { DISK_ALERT_QUERY_KEY, fetchDiskAlert } from './diskAlert';
import { fetchHarnessAutoUpdate, HARNESS_AUTO_UPDATE_QUERY_KEY } from './harnessAutoUpdate';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY, fetchBackendRestartRecovery } from './backendRestartRecovery';
import { fetchUsageLimitHold, USAGE_LIMIT_HOLD_QUERY_KEY } from './usageLimitHold';
import { useConnectionBreakFeed } from './useConnectionBreak';
import { publishUsageLimitHold } from './useUsageLimitHoldEntry';
import { BUDGET_HOLDS_QUERY_KEY, fetchBudgetHolds } from './budgetHolds';
import { useDismissedPlanUsageAlerts } from './planUsageAlerts';
import type { SettingsConfig } from '../components/Settings/types';
import { useAgentQuestionFeed } from './agentQuestions';
import { GITHUB_APP_QUERY_KEY, loadGitHubApp } from '../components/Settings/sections/githubAppApi';
import {
  ANYWHERE_STATUS_QUERY_KEY,
  MCP_OAUTH_APPROVALS_QUERY_KEY,
  fetchMcpSignInApprovals,
  loadAnywhereStatus,
} from '../components/Settings/anywhere/anywhereApi';
import {
  BOTS_ACCESS_REQUESTS_QUERY_KEY,
  BOTS_CONNECTOR_NOTICES_QUERY_KEY,
  fetchConnectorAccessRequests,
  fetchConnectorNotices,
} from '../components/Settings/anywhere/botsApi';
import { CHAT_PLACES_QUERY_KEY, fetchChatPlaces } from '../components/Settings/anywhere/integrationsApi';

// PAN-7283: what a decision is, and how each feed becomes one, is shared with the server.
export {
  agentQuestionDecisions,
  agentRequestDecisions,
  backendRestartDecisions,
  budgetHoldDecisions,
  chatPlaceDecisions,
  connectorNoticeDecisions,
  connectorRequestDecisions,
  diskAlertDecisions,
  fleetDecisions,
  githubAppDecisions,
  harnessUpdateDecisions,
  isBlockingDecision,
  mcpSignInDecisions,
  paneChoiceKind,
  unreachableMachineDecisions,
  usageLimitHoldDecisions,
  type AgentRequestRow,
  type ConversationPendingInputRow,
  type FleetNeedsYou,
  type FleetNeedsYouMachine,
  type PendingInputSource as DecisionSource,
  type UnreachableMachineRow,
} from '@overdeck/contracts';
export type Decision = NeedsYouDecision;

/** PAN-6220 FR-1: a non-OK response, a timeout, a network error, or a 200 body that is not an array all throw, so react-query keeps the last good rows and never records a success (the PAN-5541 D12 pattern). */
export async function fetchConversationPendingInput(signal?: AbortSignal): Promise<ConversationPendingInputRow[]> {
  const res = await fetchWithTimeout('/api/conversations/pending-input', { signal });
  if (!res.ok) throw new Error(`pending-input fetch failed: ${res.status}`);
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error('pending-input fetch: malformed body');
  return body as ConversationPendingInputRow[];
}

/** PAN-5541 D12: a non-OK response, a timeout, a network error, or a 200 body whose `requests` is not an array all throw, so react-query keeps the last good rows instead of answering []. */
export function fetchAgentRequests(signal?: AbortSignal): Promise<AgentRequestRow[]> {
  return fetchWithTimeout('/api/agent-requests', { signal }).then(async (res) => {
    if (!res.ok) throw new Error(`agent-requests fetch failed: ${res.status}`);
    const body: { requests?: unknown } = await res.json();
    if (!Array.isArray(body?.requests)) throw new Error('agent-requests fetch: malformed body');
    return body.requests as AgentRequestRow[];
  });
}

/** PAN-5541: pending agent requests as decisions, from the shared ['agent-requests'] query. */
export function usePendingAgentRequestDecisions(): { decisions: Decision[]; isFetched: boolean } {
  const polling = useNeedsYouPolling();
  const { data: rows = [], isFetched } = useQuery({
    queryKey: ['agent-requests'],
    queryFn: ({ signal }) => fetchAgentRequests(signal),
    ...polling,
    retry: false,
  });
  const decisions = agentRequestDecisions(Array.isArray(rows) ? rows : []);
  return { decisions, isFetched };
}

/** PAN-5541 D9: the conversation rows with each pending agent request's kind folded in, for local list sectioning only. */
export function withPendingAgentRequests<C extends { name: string; pendingInputCount?: number; pendingInputKinds?: ReadonlyArray<string> }>(
  conversations: readonly C[],
  requests: readonly Decision[],
): C[] {
  const kindsByOwner = new Map<string, Set<string>>();
  for (const decision of requests) {
    const request = decision.agentRequest;
    if (!request) continue;
    for (const asker of agentRequestAskers(request)) {
      if (asker.agentKind !== 'conversation') continue;
      const set = kindsByOwner.get(asker.agentId) ?? new Set<string>();
      for (const kind of decision.kinds) set.add(kind);
      kindsByOwner.set(asker.agentId, set);
    }
  }
  return conversations.map((conversation) => {
    const added = kindsByOwner.get(conversation.name);
    if (!added) return conversation;
    const existing = conversation.pendingInputKinds ?? [];
    const kinds = [...new Set([...existing, ...added])];
    if (kinds.length === existing.length) return conversation;
    return { ...conversation, pendingInputKinds: kinds, pendingInputCount: kinds.length };
  });
}

/**
 * PAN-5681: the conversation rows with each pane choice menu from the
 * pending-input feed folded in as `paneChoice` or `usageLimit`, for local list
 * sectioning and the row indicator. The list read carries no pane read, so
 * without this a conversation held by the usage-limit menu looked idle.
 *
 * PAN-7057: and each permission prompt as `permissionRequest` with the time it
 * began waiting. The server folds it too; the feed here is up to a poll newer.
 */
export function withPendingPaneChoices<C extends { name: string; pendingInputCount?: number; pendingInputKinds?: ReadonlyArray<string>; approvalWaitingSince?: string }>(
  conversations: readonly C[],
  feedRows: readonly ConversationPendingInputRow[],
): C[] {
  const byName = new Map(feedRows.filter((row) => row.pendingPaneChoice || row.pendingPermission).map((row) => [row.name, row]));
  if (byName.size === 0) return [...conversations];
  return conversations.map((conversation) => {
    const row = byName.get(conversation.name);
    if (!row) return conversation;
    const existing = conversation.pendingInputKinds ?? [];
    const kinds = [...new Set([
      ...existing,
      ...(row.pendingPaneChoice ? [paneChoiceKind(row.pendingPaneChoice)] : []),
      ...(row.pendingPermission ? ['permissionRequest'] : []),
    ])];
    const since = row.pendingPermission?.since ?? conversation.approvalWaitingSince;
    if (kinds.length === existing.length && since === conversation.approvalWaitingSince) return conversation;
    return { ...conversation, pendingInputKinds: kinds, pendingInputCount: kinds.length, ...(since ? { approvalWaitingSince: since } : {}) };
  });
}

/** The shared pending-input feed rows (same query key as the decision surfaces, so no extra poll). */
export function useConversationPendingInputRows(): ConversationPendingInputRow[] {
  const polling = useNeedsYouPolling();
  const { data } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });
  return Array.isArray(data) ? data : EMPTY_PENDING_INPUT_ROWS;
}

const EMPTY_PENDING_INPUT_ROWS: ConversationPendingInputRow[] = [];

const EMPTY_FLEET: FleetNeedsYou = { machines: [], unreachable: [] };

export function fetchFleetNeedsYou(signal?: AbortSignal): Promise<FleetNeedsYou> {
  return fetchWithTimeout('/api/fleet/needs-you', { signal })
    .then((res) => (res.ok ? res.json() : EMPTY_FLEET))
    .then((body: { machines?: unknown; unreachable?: unknown }) => ({
      machines: Array.isArray(body?.machines) ? body.machines as FleetNeedsYouMachine[] : [],
      unreachable: Array.isArray(body?.unreachable) ? body.unreachable as UnreachableMachineRow[] : [],
    }))
    .catch(() => EMPTY_FLEET);
}

/**
 * The same union in `PendingInputSubject` shape, as a drop-in for every consumer
 * of `selectPendingInputSubjects`. Those consumers carry real dedup and
 * answered/dismissed logic that must keep working — the only defect is that the
 * selector cannot see conversations, so widen the source rather than rewrite them.
 */
export function usePendingInputSubjects(): PendingInputSubject[] {
  const polling = useNeedsYouPolling();
  const agentSubjects = useDashboardStore(selectPendingInputSubjects);
  const { data: convRows = [] } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });

  // The REST door can hand back a non-array (error body served with 200, a shape change upstream).
  return useMemo(
    () => [...agentSubjects, ...conversationPendingInputSubjects(Array.isArray(convRows) ? convRows : [])],
    [agentSubjects, convRows],
  );
}

export function useDecisions(): Decision[] {
  const polling = useNeedsYouPolling();
  const agentSubjects = useDashboardStore(selectPendingInputSubjects);
  const issues = useDashboardStore(selectIssues);
  const titleByIssueId = useMemo(() => {
    const titles = new Map<string, string>();
    for (const issue of issues as Array<{ id?: string; title?: string }>) {
      if (issue?.id && issue.title) titles.set(issue.id, issue.title);
    }
    return titles;
  }, [issues]);

  // Same query key as usePendingInputDialogs so react-query dedupes the poll
  // rather than doubling it.
  const { data: convRows = [] } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });

  // PAN-4651 D-4651-15 — linked machines' rows, served from this machine's cache (no cross-machine poll).
  const { data: fleet = EMPTY_FLEET } = useQuery({
    queryKey: ['fleet-needs-you'],
    queryFn: ({ signal }) => fetchFleetNeedsYou(signal),
    ...polling,
  });

  // PAN-4941 — pending agent requests (secret requests), never a value.
  // PAN-5541 D12: retry false, so a failed refetch keeps the last good rows
  // rather than retrying into a visible gap.
  const { data: agentRequestRows = [] } = useQuery({
    queryKey: ['agent-requests'],
    queryFn: ({ signal }) => fetchAgentRequests(signal),
    ...polling,
    retry: false,
  });

  // PAN-5093 — fetchDiskAlert throws on failure, so a rejected refetch keeps
  // the last successful snapshot instead of hiding an active alert.
  const { data: diskAlert } = useQuery({
    queryKey: DISK_ALERT_QUERY_KEY,
    queryFn: ({ signal }) => fetchDiskAlert(signal),
    ...usePageStatusPolling('diskAlert', 10_000),
    retry: false,
  });

  // PAN-5108 — like the disk alert, a rejected refetch keeps the last snapshot.
  const { data: harnessAutoUpdate } = useQuery({
    queryKey: HARNESS_AUTO_UPDATE_QUERY_KEY,
    queryFn: ({ signal }) => fetchHarnessAutoUpdate(signal),
    ...usePageStatusPolling('harnessAutoUpdate', 60_000),
    retry: false,
  });

  // PAN-6896: the same query as Settings → GitHub.
  const { data: githubApp } = useQuery({
    queryKey: GITHUB_APP_QUERY_KEY,
    queryFn: ({ signal }) => loadGitHubApp(signal),
    ...usePageStatusPolling('githubApp', 60_000),
    retry: false,
  });

  // PAN-5091: like the disk alert, a rejected refetch keeps the last snapshot.
  const { data: backendRestart } = useQuery({
    queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY,
    queryFn: ({ signal }) => fetchBackendRestartRecovery(signal),
    ...polling,
    retry: false,
  });

  // PAN-5856: like the restart offer, a rejected refetch keeps the last snapshot.
  const { data: usageLimitHold } = useQuery({
    queryKey: USAGE_LIMIT_HOLD_QUERY_KEY,
    queryFn: ({ signal }) => fetchUsageLimitHold(signal),
    ...polling,
    retry: false,
  });
  useEffect(() => publishUsageLimitHold(usageLimitHold), [usageLimitHold]); // PAN-6057: rows' Limited marks
  const connectionBreaks = useConnectionBreakFeed(); // PAN-7651
  // PAN-6057 D-9: near-limit rows from the snapshot; warn_percent from the cached settings (no fetch here).
  const planUsage = useDashboardStore(selectPlanUsage);
  const { data: settingsData } = useQuery<SettingsConfig>({ queryKey: ['settings'], enabled: false });
  const warnPercent = settingsData?.usage?.warn_percent ?? 80;
  const dismissedAlerts = useDismissedPlanUsageAlerts();

  // PAN-4946 — only a root viewer (this machine's own session or the internal
  // token) can decide an MCP sign-in; a paired device never polls for one.
  const { data: anywhereStatus } = useQuery({
    queryKey: ANYWHERE_STATUS_QUERY_KEY,
    queryFn: loadAnywhereStatus,
    staleTime: 60_000,
    retry: false,
  });
  const canSeeMcpSignIns = anywhereStatus?.viewer?.kind === 'root-session' || anywhereStatus?.viewer?.kind === 'internal-token';
  const { data: mcpSignInApprovals = [] } = useQuery({
    queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY,
    queryFn: ({ signal }) => fetchMcpSignInApprovals(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });
  // PAN-5686 — bot access requests, root only like MCP sign-ins.
  const { data: connectorAccessRequests = [] } = useQuery({
    queryKey: BOTS_ACCESS_REQUESTS_QUERY_KEY,
    queryFn: ({ signal }) => fetchConnectorAccessRequests(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });
  // PAN-5070 — same stale-cache reason as the MCP sign-in block above.
  const { data: connectorNotices = [] } = useQuery({
    queryKey: BOTS_CONNECTOR_NOTICES_QUERY_KEY,
    queryFn: ({ signal }) => fetchConnectorNotices(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });
  // PAN-7895 — the places whose people the owner has not looked at, root only as well.
  const { data: chatPlaces = [] } = useQuery({
    queryKey: CHAT_PLACES_QUERY_KEY,
    queryFn: ({ signal }) => fetchChatPlaces(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });

  // PAN-6517 — budget holds, root only: both budget routes refuse every other credential.
  const { data: budgetHolds = [] } = useQuery({
    queryKey: BUDGET_HOLDS_QUERY_KEY,
    queryFn: ({ signal }) => fetchBudgetHolds(signal),
    ...polling,
    enabled: canSeeMcpSignIns,
  });

  const { questions } = useAgentQuestionFeed();
  const derivedIssueStates = useDashboardStore((s) => s.derivedIssueStateByIssueId);

  return useMemo(() => {
    const subjects = [...agentSubjects, ...conversationPendingInputSubjects(Array.isArray(convRows) ? convRows : [])];
    const out: Decision[] = [
      ...subjectsBesideHold(subjects, usageLimitHold).map((subject) => subjectDecision(subject, titleByIssueId)),
      ...feedDecisions({
        fleet,
        agentRequests: agentRequestRows,
        questions,
        diskAlert,
        harnessAutoUpdate,
        githubApp,
        backendRestart,
        usageLimitHold,
        connectionBreaks,
        planUsage: { snapshot: planUsage, warnPercent },
        derived: derivedIssueStates,
        // PAN-4946 review — a disabled query still returns its last cached rows
        // (`enabled: false` only stops refetching), so a viewer that just dropped
        // from root to device could otherwise still see a stale approval's detail.
        ...(canSeeMcpSignIns ? { mcpSignIns: mcpSignInApprovals, connectorRequests: connectorAccessRequests, connectorNotices, chatPlaces, budgetHolds } : {}),
      }, titleByIssueId).filter((decision) => !dismissedAlerts.has(decision.id)),
    ];

    // Blocking first, then oldest first — the longest-stalled agent is the one
    // costing the most.
    out.sort((a, b) => {
      if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
      if (a.since === b.since) return a.id.localeCompare(b.id);
      return a.since.localeCompare(b.since);
    });
    return out;
  }, [agentSubjects, convRows, fleet, agentRequestRows, questions, mcpSignInApprovals, connectorAccessRequests, connectorNotices, chatPlaces, budgetHolds, canSeeMcpSignIns, titleByIssueId, diskAlert, harnessAutoUpdate, githubApp, backendRestart, usageLimitHold, connectionBreaks, planUsage, warnPercent, dismissedAlerts, derivedIssueStates]);
}

/** PAN-6220 FR-2: whether the decision feeds have answered, so a phone screen can tell loading from empty. */
export interface DecisionsFreshness {
  /** This page's live snapshot has applied and the conversation feed has succeeded at least once. */
  loaded: boolean;
  /** The `/ws/rpc` stream is live now. */
  live: boolean;
  /** Epoch ms of the conversation feed's last success; 0 before one. */
  conversationsAt: number;
  /** Refetch the conversation feed now. */
  refresh(): void;
}

export function useDecisionsFreshness(): DecisionsFreshness {
  const polling = useNeedsYouPolling();
  const liveSnapshot = useConnectionState((s) => s.liveSnapshot);
  const live = useConnectionPhase() === 'live';
  const { dataUpdatedAt, refetch } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });
  // cancelRefetch false: never cancel a first fetch that is still in flight (react-query's default cancels it).
  // The React Compiler memoizes this hook; no manual useCallback (lint:manual-memo).
  const refresh = (): void => { void refetch({ cancelRefetch: false }); };
  return { loaded: liveSnapshot && dataUpdatedAt > 0, live, conversationsAt: dataUpdatedAt, refresh };
}
