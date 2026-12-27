/**
 * Server-side Read Model — clean data architecture (PAN-433)
 *
 * Holds an in-memory projection of the dashboard state, bootstrapped once from
 * existing lib modules (JSON-cleaned), then maintained incrementally by domain
 * events via the shared applyEvent reducer.
 *
 * getSnapshot() returns the read model directly — no lib calls, no dirty data,
 * no Schema crashes. This is the T3Code pattern.
 */

import { Effect, Layer, Context } from 'effect';
import type { DashboardSnapshot, DomainEvent, TurnDiffSummary } from '@overdeck/contracts';
import {
  type ProjectCiSnapshot,
  type ReadModelState,
  INITIAL_READ_MODEL_STATE,
  applyEvent as applyEventReducer,
  audienceOf,
  MAX_ACTIVITY_ENTRIES,
  MAX_DIAGNOSTIC_ENTRIES,
  createIssueDelta,
  getIssueKey,
  paneAgentKey,
  trimTurnDiffSummaries,
  withPaneLivenessAlias,
} from '@overdeck/contracts';
import type { AgentSnapshot, AgentStatus, Role, AgentResolution, AgentRuntimeSnapshot, BackendPane, DerivedIssueState, TicketsBeingRead } from '@overdeck/contracts';
import { AgentsResolver, type Agent as OverdeckAgent } from '../../lib/overdeck/agents.js';
import { foldRuntimeSeed, RUNTIME_SEED_EVENT_TYPES, RUNTIME_SEED_LAST_ONLY_TYPES } from './services/runtime-seed.js';
import { projectIssueForList } from './services/issue-list-projection.js';
import { setAgentSnapshotsSource, setAgentWaitFactsSource } from './services/agent-snapshots-access.js';

// ─── Exported async helpers (used by bootstrap Effect + tests) ───────────────

/** Diagnostic rows are most of the stream, so 50 news rows sit behind many of them (PAN-6732). */
const BOOT_ACTIVITY_TRANSITIONS = 3000;

type DashboardSnapshotWithActivity = DashboardSnapshot & {
  recentActivity?: unknown[];
};

export function activityEntriesFromStoredEvents(
  events: ReadonlyArray<{ timestamp: string; payload: unknown }>,
  limit = MAX_ACTIVITY_ENTRIES,
): unknown[] {
  // Insertion order is oldest first; a same-id transition merges over the earlier one and moves last.
  const byId = new Map<unknown, Record<string, unknown>>();
  for (const event of events) {
    const entry = event.payload && typeof event.payload === 'object'
      ? event.payload as Record<string, unknown>
      : {};
    const previous = byId.get(entry.id);
    byId.delete(entry.id);
    byId.set(entry.id, { ...previous, id: entry.id, timestamp: event.timestamp, ...entry });
  }
  return [...byId.values()].reverse().slice(0, limit);
}


// PAN-1510: bootstrap previously only seeded `issuesRaw` from the projection
// cache or replaced it wholesale from `issueService.getIssues()`. Both paths
// missed issues filed during the previous dashboard's poll-write window — the
// projection cache flush is debounced at 2s, so a fresh `cache.set('github',
// 'issues', ...)` in IssueDataService can survive a restart while the
// projection cache entry remains stale. The helpers below mirror PAN-1506's
// `discoverNewAgentIds`/merge pattern for issues.

export function getIssueIdentifierKey(issue: unknown): string | null {
  if (!issue || typeof issue !== 'object') return null;
  const item = issue as { identifier?: unknown; id?: unknown };
  if (typeof item.identifier === 'string' && item.identifier.length > 0) {
    return item.identifier.toLowerCase();
  }
  if (typeof item.id === 'string' && item.id.length > 0) {
    return item.id.toLowerCase();
  }
  return null;
}

export function discoverNewIssues(
  cachedIssues: unknown[],
  currentIssues: unknown[],
): unknown[] {
  const cachedIds = new Set<string>();
  for (const issue of cachedIssues) {
    const id = getIssueIdentifierKey(issue);
    if (id !== null) cachedIds.add(id);
  }
  const newIssues: unknown[] = [];
  for (const issue of currentIssues) {
    const id = getIssueIdentifierKey(issue);
    if (id !== null && !cachedIds.has(id)) newIssues.push(issue);
  }
  return newIssues;
}

export function mergeIssuesByIdentifier(
  cachedIssues: unknown[],
  currentIssues: unknown[],
): unknown[] {
  const merged = new Map<string, unknown>();
  const unidentified: unknown[] = [];
  for (const issue of cachedIssues) {
    const id = getIssueIdentifierKey(issue);
    if (id !== null) merged.set(id, issue);
    else unidentified.push(issue);
  }
  for (const issue of currentIssues) {
    const id = getIssueIdentifierKey(issue);
    if (id !== null) merged.set(id, issue);
  }
  return [...unidentified, ...merged.values()];
}

export { shouldSkipCheckpointReconciliation } from './checkpoint-reconciliation.js';

// ─── Cached event store reference (avoids async dynamic import on each pushUpdated) ──
let _cachedEventStore: any = null;

/**
 * Fan a derived read-model event out to live subscribers only (PAN-3917).
 *
 * `emitOnly`, never `append`: `issue_state.changed` and `backend_pane.*` carry
 * facts recomputed from the tracker, the forge and the terminal backend on
 * every boot. Persisting them would resurrect dead panes and stale pipeline
 * positions on replay — exactly the stored status this issue deletes.
 */
function emitDerivedEvent(event: { type: string; payload: unknown }): void {
  try {
    if (!_cachedEventStore) {
      void import('./event-store.js').then(({ getEventStore }) => {
        _cachedEventStore = getEventStore();
        try {
          _cachedEventStore.emitOnly({ ...event, timestamp: new Date().toISOString() } as any);
        } catch { /* event store not ready */ }
      }).catch(() => {});
      return;
    }
    _cachedEventStore.emitOnly({ ...event, timestamp: new Date().toISOString() } as any);
  } catch { /* event store not ready yet */ }
}

type Jsonish = null | boolean | number | string | Jsonish[] | { [key: string]: Jsonish };

function toJsonish(value: unknown, seen = new WeakSet<object>()): Jsonish | undefined {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const next: Jsonish[] = [];
    for (const item of value) {
      const clean = toJsonish(item, seen);
      if (clean !== undefined) next.push(clean);
    }
    return next;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return null;
    seen.add(value);
    const next: { [key: string]: Jsonish } = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = toJsonish(item, seen);
      if (clean !== undefined) next[key] = clean;
    }
    seen.delete(value);
    return next;
  }
  return undefined;
}

// PAN-5178: IssueDataService.getIssues() returns one cached array until the
// next poll, and getSnapshot runs on every /ws/rpc connect and every 500 ms
// while an issue stream is open. Clean each array once.
const cleanedIssuesByInput = new WeakMap<readonly unknown[], unknown[]>();

// PAN-6485: snapshot and delta rows carry a 512-character description
// prefix (`descriptionTruncated: true`); `GET /api/issues/:id` serves the full text.
export function cleanIssues(issues: unknown[]): unknown[] {
  const cached = cleanedIssuesByInput.get(issues);
  if (cached) return cached;
  const cleaned = issues.map((issue) => projectIssueForList(toJsonish(issue) ?? null));
  cleanedIssuesByInput.set(issues, cleaned);
  return cleaned;
}

// ─── Value validators for strict literal types ──────────────────────────────

const VALID_AGENT_STATUSES = new Set<AgentStatus>(["starting", "running", "stopped", "error", "unknown"]);
const VALID_ROLES = new Set<Role>(["plan", "work", "review", "test", "ship", "flywheel", "strike", "sequencer", "knowledge", "worker"]);
const VALID_RESOLUTIONS = new Set<AgentResolution>(["working", "done", "needs_input", "stuck", "completed", "unclear", "abandoned", "api_error"]);
type SpecialistAgentName = 'review-agent' | 'test-agent' | 'merge-agent' | 'uat-agent';
type SpecialistLifecycleState = 'active' | 'sleeping' | 'uninitialized';

const VALID_SPECIALIST_NAMES = new Set<SpecialistAgentName>(["review-agent", "test-agent", "merge-agent", "uat-agent"]);
const VALID_SPECIALIST_LIFECYCLE_STATES = new Set<SpecialistLifecycleState>(["active", "sleeping", "uninitialized"]);
export function toAgentStatus(v: unknown): AgentStatus {
  return VALID_AGENT_STATUSES.has(v as AgentStatus) ? v as AgentStatus : "unknown";
}

export function toRole(v: unknown): Role | undefined {
  return v && VALID_ROLES.has(v as Role) ? v as Role : undefined;
}

export function toAgentResolution(v: unknown): AgentResolution | undefined {
  return v && VALID_RESOLUTIONS.has(v as AgentResolution) ? v as AgentResolution : undefined;
}
export function toSpecialistAgentName(v: unknown): SpecialistAgentName | undefined {
  return VALID_SPECIALIST_NAMES.has(v as SpecialistAgentName) ? v as SpecialistAgentName : undefined;
}
export function toSpecialistLifecycleState(v: unknown): SpecialistLifecycleState {
  return VALID_SPECIALIST_LIFECYCLE_STATES.has(v as SpecialistLifecycleState) ? v as SpecialistLifecycleState : "uninitialized";
}
// ─── ReadModelService ────────────────────────────────────────────────────────

/**
 * PAN-6439 review: pane trust can flip with no pane event (an inventory that
 * recovers with zero panes), so readers that cache served statuses — the live
 * briefing writer — subscribe here to re-read. Returns the unsubscribe.
 */
const paneTrustListeners = new Set<() => void>();
export function onPaneInventoryTrusted(listener: () => void): () => void {
  paneTrustListeners.add(listener);
  return () => paneTrustListeners.delete(listener);
}

/** PAN-6439: the snapshot fields the live session-context briefing renders. */
export type BriefingSnapshot = Pick<DashboardSnapshot, 'agents' | 'memory'>;

export interface ReadModelServiceShape {
  /** Return the current read model state as a DashboardSnapshot. */
  readonly getSnapshot: Effect.Effect<DashboardSnapshotWithActivity>;
  /** Return a single pending channel permission request without rebuilding a full snapshot. */
  readonly getChannelPermissionRequest: (
    requestId: string,
  ) => Effect.Effect<import('@overdeck/contracts').ChannelPermissionRequestSnapshot | null>;
  /** Return a recent resolved channel permission decision for safe delivery retries. */
  readonly getResolvedChannelPermissionDecision: (
    requestId: string,
  ) => Effect.Effect<import('@overdeck/contracts').ResolvedChannelPermissionDecision | null>;
  /** Return in-memory turn diff summaries for a single agent. */
  readonly getTurnDiffSummaries: (agentId: string) => Effect.Effect<TurnDiffSummary[]>;
  /** Return the agentId for a given sessionId (from agent snapshot or runtime claudeSessionId). */
  readonly getAgentIdBySessionId: (sessionId: string) => Effect.Effect<string | null>;
  /** PAN-6439: served agent rows from memory; never refreshes issues or panes. */
  readonly getAgentSnapshots: Effect.Effect<AgentSnapshot[]>;
  /** PAN-6439: one served agent row from memory, or null. */
  readonly getAgentById: (agentId: string) => Effect.Effect<AgentSnapshot | null>;
  /** PAN-6439: lowercase agent id → lowercase issue id; same Map until agentsById changes. */
  readonly getAgentIssueLookup: Effect.Effect<ReadonlyMap<string, string>>;
  /** PAN-6439: the two fields the live briefing renders. */
  readonly getBriefingSnapshot: Effect.Effect<BriefingSnapshot>;
  /** PAN-6439: detailed activity, newest-first, at most 200. */
  readonly getDetailedActivity: Effect.Effect<unknown[]>;
  /** PAN-6698: one project's default-branch CI record from memory, or null. */
  readonly getProjectCi: (projectKey: string) => ProjectCiSnapshot | null;
  /** Apply a domain event to the read model (called by event store on append). */
  readonly applyEvent: (event: DomainEvent) => void;
  /** Bootstrap the read model from existing lib module state. */
  readonly bootstrap: Effect.Effect<void>;
}

// ─── Overdeck → legacy AgentSnapshot adapter ─────────────────────────────────
//
// Maps overdeck's 18-field Agent (durable config only) to the legacy
// AgentSnapshot wire format. Runtime/ephemeral fields (lastActivity, branch,
// costSoFar, phase, hasPendingQuestion, etc.) start undefined and are filled
// by in-memory events from the enrichment poller and domain event stream.

function overdeckStatusToLegacy(
  status: OverdeckAgent['status'],
): AgentStatus {
  if (status === 'crashed') return 'error';
  // 'idle'/'waiting' = agent is alive but waiting (tool-call paused, AUQ, etc.)
  if (status === 'idle' || status === 'waiting') return 'running';
  return status; // 'starting' | 'running' | 'stopped' are 1:1
}

export function agentSnapshotFromOverdeck(agent: OverdeckAgent): AgentSnapshot {
  return {
    id: agent.id,
    issueId: agent.issueId,
    workspace: agent.workspace || undefined,
    runtime: agent.harness,
    model: agent.model,
    status: overdeckStatusToLegacy(agent.status),
    startedAt: agent.startedAt?.toISOString(),
    sessionId: agent.sessionId ?? undefined,
    role: agent.role,
    stoppedByUser: agent.stoppedByUser ?? undefined,
    paused: agent.paused ?? undefined,
    pausedReason: agent.pausedReason ?? undefined,
    troubled: agent.troubled ?? undefined,
    consecutiveFailures: agent.consecutiveFailures,
    firstFailureInRunAt: agent.firstFailureInRunAt?.toISOString(),
    lastFailureNextRetryAt: agent.lastFailureNextRetryAt?.toISOString(),
  };
}

// ─── Served agent status: derived from the backend inventory (#4098) ─────────
//
// `agentsById` holds each agent's last stored status, copied at boot, so a dead
// agent kept `running` in every snapshot. Overdeck stores no status it can
// derive: at serve time a row that CLAIMS to be live (`running`/`starting`)
// keeps the claim only while the terminal backend hosts a non-exited pane for
// it. Downgrade only — a stored `stopped`/`error` is operator or supervisor
// intent (on Herdr a stopped agent's pane can outlive the stop), and `paused`
// / `stoppedByUser` are separate fields that pass through untouched.

/** Stored statuses that claim a live agent; only these are checked against the inventory. */
const CLAIMED_LIVE_STATUSES: ReadonlySet<AgentStatus> = new Set(['running', 'starting']);

/**
 * The managed agent ids the backend inventory can answer for — the same
 * filter `GET /api/agents` applies. Other rows (e.g. `sequencer-runner`) are
 * absent from the tmux inventory by design, so their stored status is served.
 */
function isInventoryAnsweredAgentId(id: string): boolean {
  return id.startsWith('agent-') || id.startsWith('planning-') || id.startsWith('strike-');
}

/**
 * `trusted`: the inventory has been read successfully at least once, so
 * `backendPanesById` is a real answer (current, or the last good one while the
 * backend is briefly unreadable). `unavailable`: no read has ever succeeded —
 * the dashboard booted before Herdr — so absence of a pane proves nothing.
 */
export type PaneInventoryTrust = 'trusted' | 'unavailable';

/**
 * Agent rows as the terminal backend sees them. A row claiming to be live with
 * no live pane reads `stopped` (or `unknown` while the inventory has never
 * answered). Panes match by `paneAgentKey`: the agent id, never a Herdr handle
 * (PAN-7454); on tmux a pane's agent id is its session name.
 * There is no issue+role fallback: a dead and a live agent of one issue share
 * issue and role, and the fallback would report the dead one running.
 */
export function deriveServedAgentStatuses(
  agents: readonly AgentSnapshot[],
  panesById: Readonly<Record<string, BackendPane>>,
  inventory: PaneInventoryTrust,
): AgentSnapshot[] {
  const livePaneAgentIds = new Set<string>();
  for (const pane of Object.values(panesById)) {
    if (pane.state === 'exited') continue;
    livePaneAgentIds.add(paneAgentKey(pane));
  }
  return agents.map((stored) => {
    // #4105: a row restored from an older event may carry only the deprecated
    // `hasLiveTmuxSession`; serve `hasLivePane` beside it.
    const agent = withPaneLivenessAlias(stored);
    if (!CLAIMED_LIVE_STATUSES.has(agent.status)) return agent;
    if (!isInventoryAnsweredAgentId(agent.id)) return agent;
    if (livePaneAgentIds.has(agent.id)) return agent;
    // A trusted inventory with no live pane is a fact: the liveness flags follow
    // the derived status, so no reader sees `stopped` beside a stale `true`.
    // An inventory that never answered proves nothing, so they pass through.
    return inventory === 'trusted'
      ? { ...agent, status: 'stopped' as const, hasLivePane: false, hasLiveTmuxSession: false }
      : { ...agent, status: 'unknown' as const };
  });
}

export class ReadModelService extends Context.Service<
  ReadModelService,
  ReadModelServiceShape
>()('overdeck/dashboard/ReadModelService') {}

// ─── Live implementation ─────────────────────────────────────────────────────

export const ReadModelServiceLive = Layer.effect(
  ReadModelService,
  Effect.gen(function* () {
    let state: ReadModelState = { ...INITIAL_READ_MODEL_STATE };
    // #4098: becomes `trusted` after the first non-degraded inventory read and
    // stays so — a later failed read serves the last-good panes, never `[]`.
    let paneInventory: PaneInventoryTrust = 'unavailable';
    // PAN-6439: set only after the first inventory read finished; before that `degraded` means nothing.
    let answeredInventory: {
      isBackendInventoryDegraded(): boolean;
      getBackendPanes(): Promise<readonly BackendPane[]>;
    } | null = null;
    function markInventoryTrusted(): void {
      if (paneInventory === 'trusted') return;
      paneInventory = 'trusted';
      for (const listener of [...paneTrustListeners]) {
        try { listener(); } catch { /* a listener failure must not break the read */ }
      }
    }
    function refreshInventoryTrust(): void {
      if (paneInventory !== 'unavailable' || !answeredInventory) return;
      const inventory = answeredInventory;
      if (!inventory.isBackendInventoryDegraded()) {
        markInventoryTrusted();
        return;
      }
      // Degraded: the enrichment poller skips its cycle, so nudge a TTL-gated, coalesced re-read.
      // Never awaited; when it recovers, trust flips and trust listeners re-read.
      void inventory.getBackendPanes()
        .then(() => { if (!inventory.isBackendInventoryDegraded()) markInventoryTrusted(); })
        .catch(() => undefined);
    }

    function cloneTurnDiffSummaries(summaries: TurnDiffSummary[] | undefined): TurnDiffSummary[] {
      if (!summaries || summaries.length === 0) return [];
      return summaries.map(summary => ({
        ...summary,
        files: summary.files.map(file => ({ ...file })),
        assistantMessageId: summary.assistantMessageId ?? undefined,
        checkpointRef: summary.checkpointRef ?? undefined,
      }));
    }

    function buildSnapshot(): DashboardSnapshotWithActivity {
      // turnDiffSummariesByAgentId is intentionally excluded from the snapshot.
      //
      // Per-agent checkpoint history can grow to thousands of turns × hundreds
      // of files; in production we measured 484 MB across 44 agents, which the
      // browser's WebSocket client rejects as "Max payload size exceeded" and
      // closes the socket with code 1006 — leaving the kanban and command deck
      // perpetually empty. The data is still maintained in `state` and served
      // on-demand via GET /api/agents/:id/diffs, so chat-timeline components
      // fetch it only for the agent the user is actually viewing.
      return {
        sequence: state.sequence,
        // #4098: status is derived from the backend inventory, not the stored copy.
        agents: deriveServedAgentStatuses(Object.values(state.agentsById), state.backendPanesById, paneInventory),
        // PAN-1048 — specialistsByName projection retired. The DashboardSnapshot
        // schema still has a `specialists` field for backward compat with the
        // wire format; we always send an empty array and clients derive the
        // same data from agentsById filtered by role.
        specialists: [],
        // PAN-3917 FR-6 / FR-12 — the two derived read models. Neither is
        // stored: the snapshot is rebuilt from the tracker, the forge and the
        // terminal backend on every connect.
        derivedIssueStates: Object.values(state.derivedIssueStateByIssueId),
        backendPanes: Object.values(state.backendPanesById),
        agentRuntimeById: state.agentRuntimeById,
        channelPermissionRequests: Object.values(state.channelPermissionRequestsById ?? {}),
        issues: state.issuesRaw,
        recentActivity: state.recentActivity,
        resources: state.resources ?? undefined,
        memory: {
          observationsByIssueId: state.observationsByIssueId,
          statusByIssueId: state.statusByIssueId,
          rollupsByIssueId: state.rollupsByIssueId,
          resetMarkersByScopeId: state.resetMarkersByScopeId,
          healthByIssueId: state.healthByIssueId,
        },
        scanProgress: state.scanProgress,
        enrichStats: state.enrichStats,
        enrichProgressBySessionId: state.enrichProgressBySessionId,
        embedProgressBySessionId: state.embedProgressBySessionId,
        ciByProjectKey: state.ciByProjectKey,
        ticketsBeingRead: state.ticketsBeingRead,
        // PAN-3729: the restart-approval banner reads the gate from the
        // snapshot on connect and from restart_gate.changed events after that
        // — the frontend never polls the gate endpoints.
        restartGate: state.restartGate ?? undefined,
        // PAN-4264: GitHub quota view, pushed by github_quota.changed (emitOnly).
        githubQuota: state.githubQuota ?? undefined,
        // PAN-6698: open PRs of the GitHub state store, pushed by github.pr_state_changed (emitOnly).
        githubPrs: state.githubPrs,
        // PAN-6054: plan usage, pushed by plan_usage.changed (emitOnly).
        planUsage: state.planUsage ?? undefined,
        // PAN-3751: in-flight deploys, derived server-side from runtime files.
        deployByProjectKey: state.deployByProjectKey,
        shutdown: state.shutdown,
        conversationSearchActivity: state.conversationSearchActivity,
        timestamp: new Date().toISOString(),
      };
    }

    const applyEvent = (event: DomainEvent): void => {
      state = applyEventReducer(state, event);
    };

    // ── PAN-6439: lightweight accessors over the in-memory state ─────────────
    // They never refresh tracker issues, never import modules and never rebuild
    // derived maps — internal pollers and per-event hooks use these, while
    // getSnapshot stays for the WebSocket getSnapshot RPC.
    function readServedAgents(): AgentSnapshot[] {
      refreshInventoryTrust();
      return deriveServedAgentStatuses(Object.values(state.agentsById), state.backendPanesById, paneInventory);
    }
    const getAgentSnapshots: Effect.Effect<AgentSnapshot[]> = Effect.sync(readServedAgents);
    const getAgentById = (agentId: string): Effect.Effect<AgentSnapshot | null> =>
      Effect.sync(() => {
        refreshInventoryTrust();
        const stored = state.agentsById[agentId];
        return stored ? (deriveServedAgentStatuses([stored], state.backendPanesById, paneInventory)[0] ?? null) : null;
      });
    let lookupSource: ReadModelState['agentsById'] | null = null;
    let lookup: ReadonlyMap<string, string> = new Map();
    const getAgentIssueLookup: Effect.Effect<ReadonlyMap<string, string>> = Effect.sync(() => {
      if (lookupSource !== state.agentsById) {
        const next = new Map<string, string>();
        for (const agent of Object.values(state.agentsById)) {
          if (typeof agent.id === 'string' && typeof agent.issueId === 'string') {
            next.set(agent.id.toLowerCase(), agent.issueId.toLowerCase());
          }
        }
        lookup = next;
        lookupSource = state.agentsById;
      }
      return lookup;
    });
    const getBriefingSnapshot: Effect.Effect<BriefingSnapshot> = Effect.sync(() => ({
      agents: readServedAgents(),
      memory: {
        observationsByIssueId: state.observationsByIssueId,
        statusByIssueId: state.statusByIssueId,
        rollupsByIssueId: state.rollupsByIssueId,
        resetMarkersByScopeId: state.resetMarkersByScopeId,
        healthByIssueId: state.healthByIssueId,
      },
    }));
    const getDetailedActivity: Effect.Effect<unknown[]> = Effect.sync(() => [...state.detailedActivity]);

    const getSnapshot: Effect.Effect<DashboardSnapshotWithActivity> = Effect.gen(function* () {
      // Refresh issues from the shared issue service before building snapshot.
      // IssueDataService polls trackers in the background; its cached issues are
      // the freshest available without blocking on API calls.
      //
      // PAN-1510: merge issueService's view with the current state.issuesRaw
      // so a hard browser reload always reflects the union of (projection
      // cache + freshest issueService data). issueService entries win on
      // identifier conflicts (fresher status, labels, etc.), and cached
      // entries that issueService is missing (transient empty fetch,
      // partial poll, single-tracker failure) are preserved instead of
      // dropped. Identifier-based merge is the same shape PAN-1506 used to
      // surface newly-spawned agents through the bootstrap fast-path.
      try {
        const { getSharedIssueService } = yield* Effect.promise(
          () => import('./services/issue-service-singleton.js'),
        );
        const issueService = getSharedIssueService();
        const currentIssues = cleanIssues(issueService.getIssues());
        if (currentIssues.length > 0 || state.issuesRaw.length === 0) {
          state = {
            ...state,
            issuesRaw: mergeIssuesByIdentifier(state.issuesRaw, currentIssues),
          };
        }
      } catch (err) {
        console.error('[ReadModel] Failed to refresh issues for snapshot:', err);
      }

      // PAN-3917: the derived read models are recomputed, never replayed. Seed
      // both maps from their owners so a fresh connect sees current facts even
      // before the next change event.
      try {
        const [{ getSharedIssueService }, { getBackendPanes, isBackendInventoryDegraded }] = yield* Effect.promise(() => Promise.all([
          import('./services/issue-service-singleton.js'),
          import('./services/backend-inventory.js'),
        ]));
        const derivedIssueStateByIssueId: Record<string, DerivedIssueState> = {};
        for (const derived of getSharedIssueService().listDerivedStates()) {
          derivedIssueStateByIssueId[derived.issueId] = derived;
        }
        const backendPanesById: Record<string, BackendPane> = {};
        for (const pane of yield* Effect.promise(() => getBackendPanes())) {
          backendPanesById[pane.id] = pane;
        }
        if (!isBackendInventoryDegraded()) paneInventory = 'trusted';
        state = { ...state, derivedIssueStateByIssueId, backendPanesById };
      } catch (err) {
        console.error('[ReadModel] Failed to refresh the derived read model for snapshot:', err);
      }

      return buildSnapshot();
    });

    const getChannelPermissionRequest = (
      requestId: string,
    ): Effect.Effect<import('@overdeck/contracts').ChannelPermissionRequestSnapshot | null> =>
      Effect.succeed(state.channelPermissionRequestsById?.[requestId] ?? null);

    const getResolvedChannelPermissionDecision = (
      requestId: string,
    ): Effect.Effect<import('@overdeck/contracts').ResolvedChannelPermissionDecision | null> =>
      Effect.succeed(state.resolvedChannelPermissionDecisionsById?.[requestId] ?? null);

    const getTurnDiffSummaries = (agentId: string): Effect.Effect<TurnDiffSummary[]> =>
      Effect.sync(() => cloneTurnDiffSummaries(state.turnDiffSummariesByAgentId[agentId]));

    const getAgentIdBySessionId = (sessionId: string): Effect.Effect<string | null> =>
      Effect.sync(() => state.agentIdBySessionId[sessionId] ?? null);

    // ── Bootstrap inline during layer construction ───────────────────────────
    const agentsResolver = yield* AgentsResolver;
    yield* Effect.gen(function* () {
      // Agents come from AgentsResolver. There is no status reconstruction to
      // do: pipeline position is derived per read (FR-6).
      const overdeckAgents = yield* agentsResolver.list({});

      const agentsById: Record<string, AgentSnapshot> = Object.fromEntries(
        overdeckAgents.map((a) => [a.id, agentSnapshotFromOverdeck(a)]),
      );

      // ── Sequence from event store (labels the snapshot, not a replay source) ─
      let sequence = 0;
      let recentActivity: unknown[] = [];
      let diagnosticActivity: unknown[] = [];
      let agentRuntimeById: Record<string, AgentRuntimeSnapshot> = {};
      try {
        const { getEventStore } = yield* Effect.promise(
          () => import('./event-store.js'),
        );
        const eventStore = getEventStore();
        sequence = eventStore.getLatestSequence();
        const activity = activityEntriesFromStoredEvents(
          eventStore.queryByType('activity.entry', BOOT_ACTIVITY_TRANSITIONS),
          BOOT_ACTIVITY_TRANSITIONS,
        ) as Array<{ audience?: unknown }>;
        recentActivity = activity.filter((row) => audienceOf(row) !== 'diagnostic').slice(0, MAX_ACTIVITY_ENTRIES);
        diagnosticActivity = activity.filter((row) => audienceOf(row) === 'diagnostic').slice(0, MAX_DIAGNOSTIC_ENTRIES);

        try {
          const seedT0 = performance.now();
          const runtimeEvents = eventStore.queryRuntimeHistory(RUNTIME_SEED_EVENT_TYPES, Object.keys(agentsById), RUNTIME_SEED_LAST_ONLY_TYPES);
          agentRuntimeById = foldRuntimeSeed(runtimeEvents, agentsById);
          console.log(
            `[ReadModel] Seeded ${Object.keys(agentRuntimeById).length} runtime entries ` +
            `from ${runtimeEvents.length} events in ${Math.round(performance.now() - seedT0)} ms`,
          );
        } catch (err) {
          console.error('[ReadModel] Failed to seed the runtime map:', err);
        }
      } catch (err) {
        console.error('[ReadModel] Failed to read the event-store sequence:', err);
      }

      state = {
        ...INITIAL_READ_MODEL_STATE,
        sequence,
        agentsById,
        agentRuntimeById,
        issuesRaw: [],
        recentActivity,
        diagnosticActivity,
      };

      console.log(
        `[ReadModel] Bootstrapped from local database: ` +
        `${Object.keys(agentsById).length} agents, seq=${sequence}`,
      );

      // ── Checkpoint reconciliation (deferred — non-blocking) ──────────────────
      // Fire-and-forget: scan workspaces for git checkpoints in the background
      // so the ReadModel layer resolves immediately and the dashboard starts fast.
      // PAN-6151: two git spawns per agent (checkpoint-reconciliation.ts).
      void (async () => {
        try {
          const { reconcileCheckpointSummaries } = await import('./checkpoint-reconciliation.js');
          const reconciled = await reconcileCheckpointSummaries(
            Object.values(state.agentsById),
            (agentId) => (state.turnDiffSummariesByAgentId[agentId]?.length ?? 0) > 0,
            (agentId, summaries) => {
              state = {
                ...state,
                turnDiffSummariesByAgentId: { ...state.turnDiffSummariesByAgentId, [agentId]: trimTurnDiffSummaries(summaries) },
              };
            },
          );
          if (reconciled > 0) console.log(`[ReadModel] Reconciled checkpoints for ${reconciled} agent(s)`);
        } catch (err) {
          console.warn('[ReadModel] Checkpoint reconciliation failed:', err);
        }
      })();

      // ── Issue listener (always) ──────────────────────────────────────────────
      // Issues come from external trackers (Linear/GitHub) with unpredictable shapes.
      // JSON round-trip strips undefined values that can't be serialized over WebSocket.
      try {
        const { getSharedIssueService } = yield* Effect.promise(
          () => import('./services/issue-service-singleton.js'),
        );
        const issueService = getSharedIssueService();

        // PAN-1510: merge issueService's view with whatever the projection
        // cache loaded so newly-filed issues (filed during the previous
        // session's debounced-flush window, or already loaded into
        // IssueDataService's in-memory cache before the read model bootstrap
        // wired its onIssuesChanged callback) reach `issuesRaw`. Without the
        // merge, the bootstrap window between issueService.start() loading
        // its SQLite cache and read-model wiring `onIssuesChanged` could
        // strand fresh issues — the subsequent `pushSnapshot` would either
        // hit a null callback or be skipped by `issuesChanged()` because
        // `lastFetchedIssues` already matched the new GitHub fetch.
        const mergeT0 = performance.now();
        const currentIssues = cleanIssues(issueService.getIssues());
        if (currentIssues.length > 0 || state.issuesRaw.length === 0) {
          const newIssues = discoverNewIssues(state.issuesRaw, currentIssues);
          if (newIssues.length > 0) {
            const sample = newIssues
              .slice(0, 5)
              .map(i => getIssueIdentifierKey(i) ?? 'unknown')
              .join(', ');
            const more = newIssues.length > 5 ? `, +${newIssues.length - 5} more` : '';
            console.log(
              `[ReadModel] Bootstrap: merging ${newIssues.length} new issue(s) from issueService not in projection cache (${sample}${more})`,
            );
          }
          state = {
            ...state,
            issuesRaw: mergeIssuesByIdentifier(state.issuesRaw, currentIssues),
          };
        }
        console.log(`[boot-timing] ReadModel bootstrap merge completed at +${Math.round(performance.now() - mergeT0)}ms`);

        // PAN-5224 FR-5: the tracker-change membership trigger compares the
        // unfiltered issue set, from before the callback below can fire.
        // PAN-5261 FR-6: the raw tracker rows, never the projected `getIssues()`
        // view — a derived-state refresh alone (e.g. `verifying_on_main`) must
        // never read as a tracker change.
        const { watchTrackerIssues, noteTrackerIssues } = yield* Effect.promise(
          () => import('./services/membership-tracker-trigger.js'),
        );
        watchTrackerIssues(issueService.getCachedTrackerIssues());

        // Wire live issue updates — when IssueDataService polls new data,
        // update the read model directly AND emit to event store for
        // WebSocket subscribers (PAN-433).
        issueService.onIssuesChanged((issues) => {
          // PAN-5224 FR-5: `issues` (the callback's own argument) is
          // cycle-filtered; re-read the unfiltered set for the tracker-change
          // membership trigger's diff. PAN-5261 FR-6: the raw tracker rows,
          // never the projected `getIssues()` view — a derived-state refresh
          // alone (e.g. `verifying_on_main`) must never read as a tracker change.
          noteTrackerIssues(issueService.getCachedTrackerIssues());

          const cleaned = cleanIssues(issues);
          const delta = createIssueDelta(state.issuesRaw, cleaned);
          if (!delta) return;
          state = { ...state, issuesRaw: cleaned };

          // Snapshots and deltas carry list rows (descriptions cut to 512
          // characters, `descriptionTruncated: true`, PAN-6485). Subsequent
          // updates send complete changed rows only, preserving order.
          // These cache projections must never enter the durable event log.
          // Uses cached reference to avoid async dynamic import delay
          // (delay caused frontend to miss updates after patchIssue)
          try {
            if (!_cachedEventStore) {
              import('./event-store.js').then(({ getEventStore }) => {
                _cachedEventStore = getEventStore();
                try {
                  _cachedEventStore.emitOnly({
                    type: 'issues.delta',
                    timestamp: new Date().toISOString(),
                    payload: delta,
                  } as any);
                } catch { /* event store not ready */ }
              }).catch(() => {});
            } else {
              _cachedEventStore.emitOnly({
                type: 'issues.delta',
                timestamp: new Date().toISOString(),
                payload: delta,
              } as any);
            }
          } catch { /* event store not ready yet */ }

          // PAN-1866: debounced incremental sequencer pass on every backlog delta; PAN-1999: per project.
          const changedIds = [...delta.removed, ...delta.upserts.map(getIssueKey).filter((id): id is string => id !== null)];
          import('../../lib/backlog/backlog-auto-trigger.js').then(({ triggerIncrementalPassesForIssues }) => {
            triggerIncrementalPassesForIssues(changedIds);
          }).catch(() => {});
        });

        // PAN-3917 FR-6 — a recomputed pipeline state fans out as
        // issue_state.changed. emitOnly, never append: replaying a derived
        // state on the next boot would be storing a status we can derive.
        issueService.onDerivedStatesChanged((changed) => {
          const next = { ...state.derivedIssueStateByIssueId };
          for (const derived of changed) next[derived.issueId] = derived;
          state = { ...state, derivedIssueStateByIssueId: next };
          for (const issueState of changed) {
            emitDerivedEvent({ type: 'issue_state.changed', payload: { issueState } });
          }
        });
        // PAN-7690: which lists of tickets are not read to their end, for every page that shows tickets.
        const noteBeingRead = (reading: TicketsBeingRead[]) => {
          state = { ...state, ticketsBeingRead: reading };
          emitDerivedEvent({ type: 'issues.read_progress', payload: { reading } });
        };
        issueService.ticketReads.onChange(noteBeingRead);
        noteBeingRead(issueService.ticketReads.current());
        // #4066 review: a merge-gate evaluation (the auto-merge scheduler's,
        // every tick) that changes an issue's approval answer at its head
        // re-derives that issue, so the board's Merge button follows the gate
        // through issue_state.changed. No forge read and no frontend polling.
        const { onApprovalAtHeadChanged } = yield* Effect.promise(() => import('../../lib/cloister/approval-at-head.js'));
        onApprovalAtHeadChanged((issueId) => issueService.scheduleDerivedStateRefreshForIssues([{ identifier: issueId }]));
        // PAN-7452: the deacon says when a merged issue closes, or what holds it.
        const { onCloseOutOutlookChanged } = yield* Effect.promise(() => import('../../lib/cloister/close-out-outlook.js'));
        onCloseOutOutlookChanged((issueId) => issueService.scheduleDerivedStateRefreshForIssues([{ identifier: issueId }]));
      } catch {
        console.warn('[ReadModel] IssueDataService not available at bootstrap, starting with empty issues');
      }
    });

    // PAN-3917 FR-12 — live pane inventory fans out the same way.
    yield* Effect.promise(async () => {
      try {
        const inventory = await import('./services/backend-inventory.js');
        inventory.onBackendPanesChanged(({ changed, removed }) => {
          // PAN-6439: this fires during a real inventory read, so its answer counts.
          if (!inventory.isBackendInventoryDegraded()) markInventoryTrusted();
          const next = { ...state.backendPanesById };
          for (const pane of changed) next[pane.id] = pane;
          for (const paneId of removed) delete next[paneId];
          state = { ...state, backendPanesById: next };
          for (const pane of changed) {
            emitDerivedEvent({ type: 'backend_pane.changed', payload: { pane } });
          }
          for (const paneId of removed) {
            emitDerivedEvent({ type: 'backend_pane.removed', payload: { paneId } });
          }
        });
        await inventory.startBackendInventory();
        // PAN-6439 review: the listener only carries changes, and a read made
        // before it registered (e.g. the usage-limit hold's boot tick) filled
        // the inventory cache without publishing. Seed the whole map once, as
        // getSnapshot does, so a steady live pane is never served as stopped.
        const seeded: Record<string, BackendPane> = {};
        for (const pane of await inventory.getBackendPanes()) seeded[pane.id] = pane;
        state = { ...state, backendPanesById: seeded };
        answeredInventory = inventory;
        refreshInventoryTrust();
      } catch (err) {
        console.error('[ReadModel] Backend pane inventory unavailable:', err);
      }
    });

    setAgentSnapshotsSource(() => Effect.runPromise(getAgentSnapshots)); // PAN-4651 fleet Needs-You; PAN-6439 in-memory
    setAgentWaitFactsSource(() => ({ agents: readServedAgents(), permissions: Object.values(state.channelPermissionRequestsById ?? {}) }));
    return {
      getSnapshot,
      getChannelPermissionRequest,
      getResolvedChannelPermissionDecision,
      getTurnDiffSummaries,
      getAgentIdBySessionId,
      getAgentSnapshots,
      getAgentById,
      getAgentIssueLookup,
      getBriefingSnapshot,
      getDetailedActivity,
      getProjectCi: (projectKey) => state.ciByProjectKey[projectKey] ?? null,
      applyEvent,
      bootstrap: Effect.void,
    };
  }),
);
