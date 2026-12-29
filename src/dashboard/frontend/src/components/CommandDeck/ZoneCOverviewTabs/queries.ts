/**
 * Shared queries for ZoneCOverview tabs.
 *
 * All tab panels for the issue-selected mode pull from a small set of
 * endpoints. Centralising the query keys here lets sibling tabs share the
 * QueryClient cache (no duplicate fetches when the user switches between
 * Overview ↔ PRD ↔ Activity, etc.).
 */

import {
  useQuery, useQueryClient,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { SessionNodePresence } from '@overdeck/contracts';
import type { DocumentPlace } from '../../xbrief/ReadFromLine';
import { FORGE_READ_SPACING_MS, readForgeAnswer, useForgeRefresh } from '../../../lib/forgeRead';
import type { SettingsConfig } from '../../Settings/types';
import type { RemovedWorkspaceFolder } from '../../../lib/workspace-types';
import type { XBriefDocument } from '../../xbrief/types';

export interface PlanningSummaryResponse {
  hasPrd: boolean;
  hasState: boolean;
  hasInference?: boolean;
  acceptanceProgress?: { completed: number; total: number; percent: number };
  stashCount?: number;
  statusReviewedAt?: string;
  transcriptCount?: number;
  discussionCount?: number;
  noteCount?: number;
}

export interface PlanningArtifact {
  filename?: string;
  content?: string;
  uploadedAt?: string;
  syncedAt?: string;
}

export interface PlanningResponse extends PlanningSummaryResponse {
  prd?: string;
  state?: string;
  inference?: string;
  statusReview?: string;
  transcripts?: PlanningArtifact[];
  discussions?: PlanningArtifact[];
  notes?: PlanningArtifact[];
}

export interface ReviewerRoundSummary {
  round: number;
  status?: string;
  startedAt?: string;
  endedAt?: string;
  /** Server returns null when timestamps were missing/invalid; consumers should handle null. */
  durationSec?: number | null;
  cost?: number;
  findings?: number;
}

export interface ReviewerRoundMetadata {
  roundCount: number;
  latestRound: number;
  latestStatus?: string;
  history: ReviewerRoundSummary[];
}

export interface ActivitySection {
  type: string;
  sessionId: string;
  model: string;
  startedAt: string;
  duration: number | null;
  status: string;
  /** What the server read from the agent's pane; absent on an older server. */
  presence?: SessionNodePresence;
  runningBackgroundTaskCount?: number;
  transcript?: string;
  tmuxSession?: string;
  role?: string;
  roundMetadata?: ReviewerRoundMetadata;
  endedAt?: string | null;
  planningComplete?: boolean;
  hasJsonl?: boolean;
  awaitingInput?: boolean;
  awaitingInputPrompt?: string;
  awaitingInputReason?: string;
  pendingInputKinds?: string[];
}

export interface ActivityResponse {
  issueId: string;
  sections: ActivitySection[];
  costByStage?: Record<string, { cost: number; tokens: number }>;
  totalCost?: number;
  aggregateCost?: number | null;
  liveCost?: number | null;
  resolvedTotalCost?: number | null;
}

/** One session of one agent. An agent can own several sessions, and agents can share one. */
export interface SessionCost {
  sessionId: string;
  agentId: string | null;
  cost: number;
  tokenCount: number;
}

export interface IssueCostData {
  issueId: string;
  totalCost: number;
  resolvedTotalCost?: number | null;
  aggregateCost?: number | null;
  liveCost?: number | null;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  sessions: SessionCost[];
  byModel: Record<string, { cost: number; tokens: number }>;
  byStage?: Record<string, { cost: number; tokens: number }>;
  /** PAN-6057: today's spend against cost_limits.per_issue_usd; null when that limit is unset. */
  dailyLimit?: { limitUsd: number; spentTodayUsd: number; alertThreshold: number } | null;
  lastUpdated?: string;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} — ${url}`);
  }
  return res.json() as Promise<T>;
}

export function usePlanningSummaryQuery(issueId: string): UseQueryResult<PlanningSummaryResponse> {
  return useQuery({
    queryKey: ['command-deck-planning', issueId, 'summary'],
    queryFn: () => fetchJson<PlanningSummaryResponse>(`/api/command-deck/planning/${issueId}?summary=1`),
    // Planning data is mostly static — 60s is sufficient
    refetchInterval: 60_000,
  });
}

export function usePlanningSummaryWithOverridesQuery(
  issueId: string,
  options?: Omit<UseQueryOptions<PlanningSummaryResponse>, 'queryKey' | 'queryFn'>,
): UseQueryResult<PlanningSummaryResponse> {
  return useQuery({
    queryKey: ['command-deck-planning', issueId, 'summary'],
    queryFn: () => fetchJson<PlanningSummaryResponse>(`/api/command-deck/planning/${issueId}?summary=1`),
    refetchInterval: 30_000,
    ...options,
  });
}

export function usePlanningQuery(
  issueId: string,
  options?: Omit<UseQueryOptions<PlanningResponse>, 'queryKey' | 'queryFn'>,
): UseQueryResult<PlanningResponse> {
  return useQuery({
    queryKey: ['command-deck-planning', issueId, 'full'],
    queryFn: () => fetchJson<PlanningResponse>(`/api/command-deck/planning/${issueId}`),
    refetchInterval: false,
    ...options,
  });
}

export function useWorkspacePlanQuery(
  issueId: string,
  options?: Omit<UseQueryOptions<XBriefDocument | null>, 'queryKey' | 'queryFn'>,
): UseQueryResult<XBriefDocument | null> {
  return useQuery({
    queryKey: ['workspace-plan', issueId],
    queryFn: async () => {
      const res = await fetch(`/api/workspaces/${issueId}/plan`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} — /api/workspaces/${issueId}/plan`);
      return res.json() as Promise<XBriefDocument>;
    },
    refetchInterval: 30_000,
    ...options,
  });
}

/** An issue's plan for the document viewer: the file's own text, with the live statuses beside it (PAN-7198). */
export interface WorkspacePlanFile {
  source: string;
  /** Live status by item and criterion ID. */
  statuses: Record<string, string>;
  criticalPath: string[];
  /** `origin`: the plan is only on the remote default branch, so it cannot be written here (PAN-7324). */
  readFrom?: DocumentPlace;
}

/** `live` refreshes fast while an agent works. The key starts like `useWorkspacePlanQuery`'s, so one invalidation covers both. */
export function useWorkspacePlanFileQuery(
  issueId: string,
  options: { enabled?: boolean; live?: boolean } = {},
): UseQueryResult<WorkspacePlanFile | null> {
  return useQuery({
    queryKey: ['workspace-plan', issueId, 'file'],
    queryFn: async () => {
      const url = `/api/workspaces/${issueId}/plan?source=file`;
      const res = await fetch(url);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} — ${url}`);
      return res.json() as Promise<WorkspacePlanFile>;
    },
    enabled: options.enabled,
    refetchInterval: options.live ? 5_000 : 30_000,
  });
}

export function useSettingsQuery(
  options?: Omit<UseQueryOptions<SettingsConfig>, 'queryKey' | 'queryFn'>,
): UseQueryResult<SettingsConfig> {
  return useQuery({
    queryKey: ['settings'],
    queryFn: () => fetchJson<SettingsConfig>('/api/settings'),
    staleTime: 30_000,
    ...options,
  });
}

export function useActivityQuery(issueId: string): UseQueryResult<ActivityResponse> {
  return useQuery({
    queryKey: ['command-deck-activity', issueId, 'summary'],
    queryFn: () => fetchJson<ActivityResponse>(`/api/command-deck/activity/${issueId}?summary=1`),
    // Poll fast (5s) when any session is active; slow (30s) when all ended/idle.
    // Prevents hammering the server for issues with no live agents.
    refetchInterval: (query) => {
      const sections = query.state.data?.sections;
      if (!sections) return 5_000;
      const hasActive = sections.some(
        (s) => s.status === 'running' || s.status === 'active',
      );
      return hasActive ? 5_000 : 30_000;
    },
  });
}

/** PAN-7177: how often a list row reads a workspace without containers, which does not change by itself. */
export const RESTING_ROW_REFETCH_MS = 300_000;

export function useIssueCostsQuery(issueId: string): UseQueryResult<IssueCostData> {
  return useQuery({
    queryKey: ['issueCosts', issueId],
    queryFn: () => fetchJson<IssueCostData>(`/api/issues/${issueId}/costs`),
    refetchInterval: 30_000,
  });
}

// ─── PR/Diff (pan-9yn5) ─────────────────────────────────────────────────────

export interface PullRequestData {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid?: string;
  mergedAt?: string;
  mergeCommit?: { oid?: string } | string | null;
  author: { login?: string; name?: string } | null;
  createdAt: string;
  updatedAt: string;
  reviewDecision: string | null;
  reviewRequests: Array<{ login?: string; name?: string; __typename?: string }>;
  statusCheckRollup: Array<{
    name?: string;
    state?: string;
    conclusion?: string;
    status?: string;
    detailsUrl?: string;
    workflowName?: string;
    __typename?: string;
  }>;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: Array<{ path: string; additions: number; deletions: number }>;
  labels: Array<{ name?: string; color?: string }>;
  mergeable: string | null;
  body: string;
}

export interface PrEndpointResponse {
  issueId: string;
  pr: PullRequestData | null;
  error?: string;
}

export interface PrDiffResponse {
  issueId: string;
  diff: string | null;
  error?: string;
}

export interface PrDetailsResponse extends PrEndpointResponse {
  diff: string | null;
}

export interface IssueCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  detailsUrl?: string | null;
  htmlUrl?: string | null;
  app?: string | null;
  workflowName?: string | null;
}

export interface IssueCheckRunsSummary {
  total: number;
  passed: number;
  failed: number;
  running: number;
  skipped: number;
  pending: number;
  cancelled: number;
}

export interface IssueCheckRunsResponse {
  issueId: string;
  pr: Pick<PullRequestData, 'number' | 'url' | 'headRefName' | 'headRefOid' | 'mergeable' | 'statusCheckRollup'> | null;
  checkRuns: IssueCheckRun[];
  summary: IssueCheckRunsSummary;
  error?: string;
}

export function useIssueCheckRunsQuery(
  issueId: string,
  options?: Omit<UseQueryOptions<IssueCheckRunsResponse>, 'queryKey' | 'queryFn'>,
): UseQueryResult<IssueCheckRunsResponse> {
  const queryKey = ['issueCheckRuns', issueId];
  useForgeRefresh(issueId, queryKey, !!issueId);
  return useQuery({
    queryKey,
    queryFn: async () => readForgeAnswer<IssueCheckRunsResponse>(await fetch(`/api/issues/${issueId}/check-runs`)),
    staleTime: FORGE_READ_SPACING_MS,
    enabled: !!issueId,
    ...options,
  });
}

export function usePrQuery(
  issueId: string,
  options?: Omit<UseQueryOptions<PrEndpointResponse>, 'queryKey' | 'queryFn'>,
): UseQueryResult<PrEndpointResponse> {
  const queryKey = ['issuePr', issueId];
  useForgeRefresh(issueId, queryKey, !!issueId);
  return useQuery({
    queryKey,
    queryFn: async () => readForgeAnswer<PrEndpointResponse>(await fetch(`/api/issues/${issueId}/pr`)),
    staleTime: FORGE_READ_SPACING_MS,
    enabled: !!issueId,
    ...options,
  });
}

export function usePrDiffQuery(issueId: string): UseQueryResult<PrDiffResponse> {
  return useQuery({
    queryKey: ['issuePr', issueId, 'details'],
    queryFn: () => fetchJson<PrDetailsResponse>(`/api/issues/${issueId}/pr/details`),
    select: (data) => ({
      issueId: data.issueId,
      diff: data.diff,
      error: data.error,
    }),
    refetchInterval: false,
  });
}

// ─── Discussions (pan-1r7j) ─────────────────────────────────────────────────

export type DiscussionSource =
  | 'linear'
  | 'jira'
  | 'github-issue'
  | 'github-pr-conversation'
  | 'github-pr-review'
  | 'github-pr-review-comment';

export interface DiscussionItem {
  id: string;
  source: DiscussionSource;
  author: string;
  body: string;
  createdAt: string;
  url?: string;
  prNumber?: number;
  reviewState?: string;
  filePath?: string;
  line?: number;
}

export interface DiscussionsResponse {
  issueId: string;
  items: DiscussionItem[];
  prNumber: number | null;
  errors?: string[];
}

export function useDiscussionsQuery(
  issueId: string,
): UseQueryResult<DiscussionsResponse> {
  const client = useQueryClient();
  const queryKey = ['issueDiscussions', issueId];
  useForgeRefresh(issueId, queryKey);
  return useQuery({
    queryKey,
    queryFn: () =>
      fetchJson<DiscussionsResponse>(`/api/issues/${issueId}/discussions`).then((read) => {
        // A source that did not answer is missing from `items`: what was known of it stays, with the error.
        const known = client.getQueryData<DiscussionsResponse>(queryKey);
        return read.errors?.length && known && known.items.length > read.items.length ? { ...known, errors: read.errors } : read;
      }),
    staleTime: FORGE_READ_SPACING_MS,
  });
}

// ─── Workspace (/api/workspaces/:issueId) ───────────────────────────────────

export interface WorkspaceContainerStatus {
  running: boolean;
  uptime: string | null;
  status?: string;
  health?: 'healthy' | 'unhealthy' | 'starting' | 'unknown';
  ports?: number[];
  lastProbeAt?: string;
  lastFailureReason?: string;
}

export interface WorkspaceStackHealth {
  healthy: boolean;
  reasons: string[];
  lastObserved: string;
  /** False when the workspace stack was never provisioned (no .devcontainer). */
  stackExpected?: boolean;
  /** PAN-5623/PAN-5250: containers stopped on purpose (memory reclaim or idle stop). */
  reclaimed?: string[];
}

export interface WorkspacePendingOperation {
  type:
    | 'approve'
    | 'close'
    | 'containerize'
    | 'start'
    | 'review'
    | 'merge'
    | 'clean'
    | 'refresh-db'
    | 'rebuild-stack'
    | 'start-stack'
    | 'stop-stack'
    | 'restart-stack'
    | 'reap-workspace';
  issueId?: string;
  startedAt: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  error?: string;
}

export interface WorkspaceData {
  exists: boolean;
  removed?: RemovedWorkspaceFolder;
  issueId: string;
  path?: string;
  frontendUrl?: string;
  apiUrl?: string;
  mrUrl?: string;
  hasAgent?: boolean;
  agentSessionId?: string | null;
  agentModel?: string;
  agentModelFull?: string;
  git?: { ahead: number; behind: number; branch: string; dirty: boolean } | null;
  repoGit?: { ahead: number; behind: number; branch: string; dirty: boolean } | null;
  services?: Array<{ name: string; url?: string }>;
  containers?: Record<string, WorkspaceContainerStatus> | null;
  stackHealth?: WorkspaceStackHealth;
  hasDocker?: boolean;
  canContainerize?: boolean;
  pendingOperation?: WorkspacePendingOperation | null;
  location?: 'local' | 'remote';
  isRemote?: boolean;
  vmName?: string;
  remotePath?: string;
  corrupted?: boolean;
}

export interface WorkspaceStackHealthBatchResponse {
  workspaces: Record<string, WorkspaceData>;
}

/** The one read of an issue's workspace; every surface that shows it shares the answer. */
export function workspaceQueryOptions(issueId: string) {
  return {
    queryKey: ['workspace', issueId],
    queryFn: () => fetchJson<WorkspaceData>(`/api/workspaces/${issueId}`),
  };
}

export function useWorkspaceQuery(
  issueId: string,
  options?: Omit<UseQueryOptions<WorkspaceData>, 'queryKey' | 'queryFn'>,
): UseQueryResult<WorkspaceData> {
  return useQuery({
    ...workspaceQueryOptions(issueId),
    refetchInterval: 30_000,
    ...options,
  });
}

export function useWorkspaceStackHealthQuery(
  issueIds: string[],
  options?: Omit<UseQueryOptions<WorkspaceStackHealthBatchResponse>, 'queryKey' | 'queryFn'>,
): UseQueryResult<WorkspaceStackHealthBatchResponse> {
  const normalizedIds = Array.from(new Set(issueIds.filter(Boolean).map((id) => id.toUpperCase()))).sort();
  return useQuery({
    queryKey: ['workspace-stack-health', normalizedIds],
    queryFn: () => fetchJson<WorkspaceStackHealthBatchResponse>(
      `/api/workspace-stack-health?issueIds=${encodeURIComponent(normalizedIds.join(','))}`,
    ),
    enabled: normalizedIds.length > 0,
    refetchInterval: 30_000,
    ...options,
  });
}
