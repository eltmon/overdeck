import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter } from 'effect/unstable/http';
import { indexPanesByAgentKey, type DerivedIssueState } from '@overdeck/contracts';

import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import {
  getAgentState,
  getAgentRuntimeState,
  listAgentStatesAsync,
  type AgentState,
} from '../../../../lib/agents.js';
import { readAgentRunCosts, resolveAgentLiveFigures } from '../../../../lib/agents/agent-live-figures.js';
import { getRuntimeSnapshot, isAgentStateServiceInProcess } from '../../../../lib/agent-runtime-mirror.js';
import { getBackendPanes } from '../../services/backend-inventory.js';
import { computeAgentEnrichment, isBlockedOnPendingInput } from '../../../../lib/agent-enrichment.js';
import { normalizeAwaitingInputPrompt } from '../../../../lib/agent-input-detection.js';
import { getWorkAgentLifecycleState } from '../../../../lib/work-agent-lifecycle.js';
import { resolveAgentGitInfo } from '../../services/git-info.js';
import { loadIssueStatesForIssues } from '../../services/derived-issue-state.js';
import { getSharedIssueService, isSharedIssueServiceStarted } from '../../services/issue-service-singleton.js';
import { buildTrackerOpenIndex } from '../../services/tracker-open-index.js';
import { withConcurrencyLimit } from '../../../../lib/concurrency.js';
import {
  AGENTS_CACHE_TTL_MS,
  agentsCache,
  buildStoppedAgentLifecycle,
  getGitStatusAsync,
  getWorkspaceLocation,
  readRemoteAgentState,
} from './shared.js';

/**
 * PAN-3070 — the health status a live agent row reports.
 *
 * A live tmux session used to mean `healthy` unconditionally, so an agent frozen
 * for hours on an unanswered tool-permission prompt was reported
 * `status: healthy` / `resolution: working` while the Decisions surface
 * simultaneously showed it as needing the operator. Two surfaces answering "is
 * this agent stuck?" from different evidence, and this one stale.
 *
 * `warning` is the value `src/lib/health.ts` already reports for an agent
 * waiting on a human, and it stays inside the fleet-view status set, so a
 * blocked agent is flagged without disappearing from any existing list.
 */
export function liveAgentHealthStatus(enrichment: {
  hasPendingQuestion?: boolean;
  pendingQuestionReason?: string;
}): 'healthy' | 'warning' {
  return isBlockedOnPendingInput(enrichment) ? 'warning' : 'healthy';
}

/** The issue a registered agent works on: its stamped id, else the one its name carries. */
function issueIdOf(state: AgentState): string {
  const name = state.id;
  const isPlanning = name.startsWith('planning-');
  const isStrike = name.startsWith('strike-');
  return state.issueId?.toUpperCase() ||
    (isPlanning ? name.replace('planning-', '') : isStrike ? name.replace('strike-', '') : name.replace('agent-', '')).toUpperCase();
}

// ─── Route: GET /api/agents ───────────────────────────────────────────────────

const AGENT_LISTING_CONCURRENCY = 8;
const REMOTE_STATE_CHECK_CONCURRENCY = 16;

/** A stopped agent stays visible this long without asking the forge. */
export const STOPPED_AGENT_RECENT_WINDOW_MS = 60 * 60 * 1000;

/** Unknown-tracker stopped agents older than this are historical. */
export const STOPPED_AGENT_DERIVED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** PAN-6480: the tracker-open index for this request, or an always-unknown lookup. */
function trackerOpenLookup(): (issueId: string) => boolean | null {
  if (!isSharedIssueServiceStarted()) return () => null;
  try {
    const service = getSharedIssueService();
    // PAN-6480 (CodeRabbit): getCachedTrackerIssues() omits an issue backfilled
    // on demand (PAN-3659) outside the active fetch window. getIssues({ cycle:
    // 'all' }) already merges fetched and backfilled rows, fetched winning on
    // a collision — the same precedence getTrackerIssue's per-issue fallback
    // gives, without a per-agent scan or touching issue-data-service.ts (its
    // line count is at the file-size allowlist cap).
    const index = buildTrackerOpenIndex({ getCachedTrackerIssues: () => service.getIssues({ cycle: 'all' }) });
    return (issueId) => index.get(issueId.toUpperCase()) ?? null;
  } catch {
    return () => null;
  }
}

/**
 * PAN-6480: true when a non-live agent is historical and must be dropped
 * before any per-agent file read or forge query.
 */
export function isHistoricalStoppedAgent(stoppedMs: number | null, trackerOpen: boolean | null, now: number): boolean {
  if (stoppedMs === null) return false;
  const ageMs = now - stoppedMs;
  if (ageMs <= STOPPED_AGENT_RECENT_WINDOW_MS) return false;
  if (trackerOpen === true) return false;
  if (trackerOpen === false) return true;
  return ageMs > STOPPED_AGENT_DERIVED_MAX_AGE_MS;
}

function parseTimestampMs(value: string | number | undefined | null): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * PAN-6480: the one instant the listing ages a non-live agent by — the pane's
 * last state change, else the runtime's last activity, else the stamped
 * `lastActivity`, else `stoppedAt`. Null when none is known.
 */
export function agentStopTimestampMs(
  paneStateSince: number | undefined,
  runtimeLastActivity: string | undefined,
  state: Pick<AgentState, 'lastActivity' | 'stoppedAt'>,
): number | null {
  return parseTimestampMs(paneStateSince ?? runtimeLastActivity ?? state.lastActivity ?? state.stoppedAt);
}

/** PAN-6480: read only for a row the route actually returns. */
async function readAgentHealth(name: string): Promise<{ killCount: number } & Record<string, unknown>> {
  const health: { killCount: number } & Record<string, unknown> = { killCount: 0 };
  const raw = await readFile(join(homedir(), '.overdeck', 'agents', name, 'health.json'), 'utf-8').catch(() => null);
  if (!raw) return health;
  try { return { ...health, ...JSON.parse(raw) }; } catch { return health; }
}

/**
 * The cache-miss body of GET /api/agents: one row per registered agent/planning/strike state.
 * PAN-6480: historical agents (closed tracker issue after 60 minutes, or
 * unknown tracker after 7 days) are dropped before any per-agent read.
 */
async function computeAgentsList(now: number): Promise<unknown[]> {
  // PAN-3917 (FR-12): the terminal backend is the inventory. `listAgentStatesAsync`
  // still supplies the PERMANENT facts stamped at spawn (issue, workspace,
  // role, harness, model, branch); every liveness and state answer below
  // comes from the pane.
  // PAN-6480: the runtime's last activity without an HTTP call — the in-process
  // mirror on the server (the value getAgentRuntimeState returns there), else unknown.
  const inProcessMirror = Effect.runSync(isAgentStateServiceInProcess());
  const runtimeLastActivityFor = (id: string): string | undefined =>
    inProcessMirror ? Effect.runSync(getRuntimeSnapshot(id))?.lastActivity : undefined;

  const panes = await getBackendPanes();
  const paneById = indexPanesByAgentKey(panes);
  const specialistIssues = new Set(
    panes
      .filter((pane) => pane.state !== 'exited' && (pane.role === 'review' || pane.role === 'test' || pane.role === 'uat'))
      .map((pane) => pane.issue)
      .filter((issue): issue is string => Boolean(issue)),
  );

  // PAN-6440: the cached async read skips non-agent dirs (conv-*, …) before reading them; the
  // second filter keeps the old check for a dir whose state.id differs from its name.
  const isListedAgent = (name: string) => name.startsWith('agent-') || name.startsWith('planning-') || name.startsWith('strike-');
  const registeredStates = (await listAgentStatesAsync({ skip: (name) => !isListedAgent(name) }))
    .filter((state) => isListedAgent(state.id));

  // PAN-6480: drop historical agents before the runtime, health and forge reads.
  // A remote relaunch writes only remote-state.json, so a stale local stop can
  // belong to a running remote agent: check that one file before dropping.
  const trackerOpen = trackerOpenLookup();
  const remoteStateById = new Map<string, Record<string, unknown>>();
  const candidateStates = (await withConcurrencyLimit(registeredStates.map((state) => async () => {
    const pane = paneById.get(state.id);
    if (pane !== undefined && pane.state !== 'exited') return state;
    const stoppedMs = agentStopTimestampMs(pane?.stateSince, runtimeLastActivityFor(state.id), state);
    if (!isHistoricalStoppedAgent(stoppedMs, trackerOpen(issueIdOf(state)), now)) return state;
    const remoteState = await readRemoteAgentState(state.id);
    remoteStateById.set(state.id, remoteState);
    return remoteState.location === 'remote' ? state : null;
  }), REMOTE_STATE_CHECK_CONCURRENCY)).filter((state): state is AgentState => state !== null);

  // PAN-3925: every stopped agent's issue derives in one batch per
  // project, started by the first stopped agent that needs it, instead
  // of a single-issue derivation (three spawns) per agent.
  let derivedBatch: Promise<Map<string, DerivedIssueState>> | null = null;
  const derivedFor = (issueId: string): Promise<DerivedIssueState | null> => {
    derivedBatch ??= loadIssueStatesForIssues(
      candidateStates
        .filter((state) => {
          const pane = paneById.get(state.id);
          if (pane !== undefined && pane.state !== 'exited') return false;
          const stoppedMs = agentStopTimestampMs(pane?.stateSince, runtimeLastActivityFor(state.id), state);
          return stoppedMs !== null && (now - stoppedMs) > STOPPED_AGENT_RECENT_WINDOW_MS;
        })
        .map(issueIdOf),
    ).catch(() => new Map<string, DerivedIssueState>());
    return derivedBatch.then((states) => states.get(issueId) ?? null);
  };

  // PAN-6440: at most AGENT_LISTING_CONCURRENCY rows build at once. No per-row catch: a throwing
  // row rejects the request, as the unbounded Promise.all did.
  const results = await withConcurrencyLimit(
    candidateStates.map((state) => async () => {
      const name = state.id;
      const isPlanning = name.startsWith('planning-');
      const isStrike = name.startsWith('strike-');
      const issueId = issueIdOf(state);
      const pane = paneById.get(name);
      const live = pane !== undefined && pane.state !== 'exited';
      const remoteState = remoteStateById.get(name) ?? await readRemoteAgentState(name);
      const isRemote = remoteState.location === 'remote';
      const runtimeData = await Effect.runPromise(getAgentRuntimeState(name));
      const startedAt = state.startedAt
        || (pane?.stateSince ? new Date(pane.stateSince).toISOString() : new Date().toISOString());
      const role = pane?.role ?? state.role ?? (isStrike ? 'strike' : isPlanning ? 'plan' : 'work');
      const runtime = (pane?.harness && pane.harness !== 'unknown' ? pane.harness : state.harness) ?? 'claude-code';
      const model = (pane?.model && pane.model !== 'unknown' ? pane.model : state.model)
        || (isPlanning ? 'opus' : 'sonnet');

      // No live pane and not remote: the agent is stopped. There is no
      // persisted `starting`/`error` status any more — a pane either
      // exists in the backend or it does not.
      if (!live && !isRemote) {
        const stoppedMs = agentStopTimestampMs(pane?.stateSince, runtimeData?.lastActivity, state);
        if (stoppedMs !== null && (now - stoppedMs) > STOPPED_AGENT_RECENT_WINDOW_MS) {
          // Keep a long-stopped agent visible while its PR is still in play.
          const derived = await derivedFor(issueId);
          const keepStoppedAgentVisible = derived !== null
            && derived.state !== 'merged' && derived.state !== 'closed' && derived.pr !== undefined;
          if (!keepStoppedAgentVisible) return null;
        }
        const health = await readAgentHealth(name);
        const lifecycle = buildStoppedAgentLifecycle(name, state, runtimeData ?? {});
        const needsInput = runtimeData?.resolution === 'needs_input';
        const pendingQuestionPrompt = needsInput
          ? normalizeAwaitingInputPrompt(
              runtimeData?.waitingNotification ||
                'Agent stopped because it needs human input or hit a blocker',
            )
          : undefined;
        const pendingQuestionReason = needsInput
          ? runtimeData?.waitingReason || 'other'
          : undefined;
        return { state, runtimeLastActivity: runtimeData?.lastActivity, row: {
          id: name,
          issueId,
          runtime,
          model,
          status: 'stopped' as const,
          paneState: pane?.state ?? 'exited',
          startedAt,
          killCount: health.killCount || 0,
          workspace: pane?.workspace ?? state.workspace ?? null,
          workspaceLocation: 'local' as const,
          // A stopped agent never shells `git` against its workspace (no
          // process cost for a row nobody is actively watching), so this
          // can only report the persisted branch, not live uncommitted/
          // commit detail.
          git: state.branch ? { branch: state.branch, uncommittedFiles: 0, latestCommit: '' } : null,
          type: 'agent',
          role,
          hasLivePane: false,
          // Deprecated alias of `hasLivePane`: true for a pane on either backend, not only tmux (#4105).
          hasLiveTmuxSession: false,
          hasPendingQuestion: needsInput,
          pendingQuestionCount: 0,
          pendingQuestionPrompt,
          pendingQuestionReason,
          resolution: runtimeData?.resolution || 'working',
          resolutionCount: runtimeData?.resolutionCount || 0,
          hasSession: lifecycle.canResumeSession,
          lifecycle,
        } };
      }

      const health = await readAgentHealth(name);
      const hasActiveSpecialist = specialistIssues.has(issueId);
      const enrichment = await computeAgentEnrichment(name, startedAt, hasActiveSpecialist);
      const workspaceLocation = isRemote ? 'remote' : await getWorkspaceLocation(issueId);
      const workspace = isRemote && remoteState.vmName
        ? `/workspace (${String(remoteState.vmName)})`
        : pane?.workspace ?? state.workspace ?? null;
      const gitStatus = workspace && !isRemote ? await getGitStatusAsync(issueId, workspace) : null;

      let contextPercent: number | null = null;
      let initialContextPercent: number | null = null;
      const agentCtxDir = join(homedir(), '.overdeck', 'agents', name);
      try {
        const ctxFile = join(agentCtxDir, 'context-pct');
        contextPercent = parseInt((await readFile(ctxFile, 'utf-8').catch(() => '')).trim(), 10) || null;
        const initCtxFile = join(agentCtxDir, 'initial-context-pct');
        initialContextPercent = parseInt((await readFile(initCtxFile, 'utf-8').catch(() => '')).trim(), 10) || null;
      } catch {}

      const blockedOnPendingInput = isBlockedOnPendingInput(enrichment);

      return { state, runtimeLastActivity: runtimeData?.lastActivity, row: {
        id: name,
        issueId,
        runtime,
        model,
        // A pane the backend reports `blocked` is waiting on the operator,
        // which is the same thing the enrichment calls a pending input.
        status: pane?.state === 'blocked' ? 'warning' as const : liveAgentHealthStatus(enrichment),
        paneState: pane?.state ?? 'unknown',
        startedAt,
        killCount: health.killCount || 0,
        workspace,
        workspaceLocation,
        git: gitStatus,
        type: 'agent',
        role,
        hasLivePane: true,
        // Deprecated alias of `hasLivePane`: true for a pane on either backend, not only tmux (#4105).
        hasLiveTmuxSession: true,
        hasPendingQuestion: enrichment.hasPendingQuestion || pane?.state === 'blocked',
        pendingQuestionCount: enrichment.pendingQuestionCount,
        pendingQuestionPrompt: enrichment.pendingQuestionPrompt,
        pendingQuestionReason: enrichment.pendingQuestionReason,
        approvalWaitingSince: enrichment.approvalWaitingSince,
        pendingInputCount: enrichment.pendingInputCount,
        pendingInputKinds: enrichment.pendingInputKinds,
        pendingAskUserQuestion: enrichment.pendingAskUserQuestion,
        // PAN-3070 — the detection wins over the runtime resolution here
        // too: `runtimeData.resolution` is written by the stop hook and
        // stays at whatever it last was, so a frozen agent reported
        // `working` even once the enrichment knew better.
        resolution: blockedOnPendingInput || pane?.state === 'blocked'
          ? 'needs_input'
          : (runtimeData?.resolution || enrichment.resolution || 'working'),
        resolutionCount: runtimeData?.resolutionCount || enrichment.resolutionCount || 0,
        contextPercent,
        initialContextPercent,
        ...(isRemote ? { remote: true, vmName: remoteState.vmName } : {}),
      } };
    }),
    AGENT_LISTING_CONCURRENCY,
  );
  // PAN-6440: one ledger read for every visible row instead of one SQL statement per agent.
  // Hidden stopped agents were dropped above, so they cost nothing here.
  const built = results.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const runCosts = readAgentRunCosts(built.map((entry) => entry.state));
  const allAgents = built.map(({ state, runtimeLastActivity, row }) => ({
    ...row,
    ...resolveAgentLiveFigures(state, { runCost: runCosts.get(state.id), runtimeLastActivity }),
  }));
  return allAgents;
}

export const getAgentsRoute = HttpRouter.add(
  'GET',
  '/api/agents',
  httpHandler(Effect.gen(function* () {
    const now = Date.now();
    if (agentsCache.data && (now - agentsCache.timestamp) < AGENTS_CACHE_TTL_MS) {
      return jsonResponse(agentsCache.data);
    }
    // PAN-6440: concurrent cold-cache requests share one build. A run superseded by
    // invalidateAgentsCache() never writes the cache.
    let run = agentsCache.inFlight;
    if (!run) {
      const started = computeAgentsList(now);
      run = started;
      agentsCache.inFlight = started;
      started.then((data) => {
        if (agentsCache.inFlight !== started) return;
        agentsCache.data = data;
        // PAN-6480: the TTL runs from when the build finished, not when it started.
        agentsCache.timestamp = Date.now();
      }, () => {}).finally(() => {
        if (agentsCache.inFlight === started) agentsCache.inFlight = null;
      });
    }
    const pending = run;
    return jsonResponse(yield* Effect.promise(() => pending));
  })),
);

// ─── Route: GET /api/agents/:id/git-info ─────────────────────────────────────
//
// Branch + worktree status for the agent's workspace (PAN-1523). Used by
// AgentOutputPanel to render the Local/Worktree/Drifted chip in the panel
// header. Work agents don't have a conversation row to enrich, so the panel
// queries this dedicated endpoint instead.

/**
 * True when the agent has a concrete workspace + issue we can evaluate git
 * state for. When false, the git-info route must NOT claim the worktree is
 * missing — an unresolvable session id (e.g. a legacy / JSONL-only "Planning
 * state" node) or an agent that never got a workspace is "unknown", not
 * "workspace gone from disk". Conflating the two made such nodes falsely render
 * "Worktree missing" in the SessionPanel chip (PAN-1718).
 */
export function agentHasResolvableWorkspace(
  agentState: AgentState | null,
): agentState is AgentState {
  return Boolean(agentState?.workspace && agentState.issueId);
}

/**
 * Benign git-info response for a session we cannot resolve to a workspace-bound
 * agent. workspaceMissing is false (not true): we have no path to stat, so we
 * cannot assert the worktree is gone. The frontend chip hides on this shape
 * (showChip = actualBranch || workspaceMissing). The genuine on-disk
 * "workspace missing" case is detected separately by resolveAgentGitInfo, which
 * stats the real path. See PAN-1718.
 */
export const UNRESOLVABLE_AGENT_GIT_INFO = {
  actualBranch: null,
  branchDrifted: false,
  workspaceMissing: false,
  expectedBranch: null,
} as const;

export const getAgentGitInfoRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/git-info',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!id.trim()) {
      return jsonResponse({ error: 'missing agent id' }, { status: 400 });
    }

    const agentState = getAgentState(id);
    if (!agentHasResolvableWorkspace(agentState)) {
      // PAN-1718: unknown session id / no workspace bound → "unknown", not
      // "worktree missing". Return the benign shape so the chip hides instead of
      // flashing a false alarm. Real on-disk absence is caught by
      // resolveAgentGitInfo below.
      return jsonResponse(UNRESOLVABLE_AGENT_GIT_INFO);
    }

    const expectedBranch = `feature/${agentState.issueId.toLowerCase()}`;
    const info = yield* Effect.promise(() =>
      resolveAgentGitInfo(agentState.workspace as string, expectedBranch),
    );
    return jsonResponse({
      ...info,
      expectedBranch,
      workspacePath: agentState.workspace,
    });
  })),
);

// ─── Route: GET /api/agents/:id/tmux-alive ──────────────────────────────────
//
// PAN-3917: the answer is the terminal backend's, whichever adapter is live.
// The path keeps its name so existing callers do not change.

export const getAgentTmuxAliveRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/tmux-alive',
  Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const agentId = params['id'] ?? '';
    const panes = yield* Effect.promise(() => getBackendPanes());
    const pane = indexPanesByAgentKey(panes).get(agentId);
    return jsonResponse({ alive: pane !== undefined && pane.state !== 'exited' });
  }),
);

// ─── Route: GET /api/agents/:id/has-session ─────────────────────────────────
// Returns whether a stopped agent has a resumable Claude session.

export const getAgentHasSessionRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/has-session',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const lifecycle = yield* Effect.promise(() => getWorkAgentLifecycleState(id));
    return jsonResponse({
      hasSession: lifecycle.canResumeSession,
      lifecycle,
    });
  })),
);
