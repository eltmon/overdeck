/**
 * DashboardStore — Zustand store with shared event reducers (PAN-428 B4, PAN-433)
 *
 * Replaces React Query polling with event-sourced state.
 * The store receives a full snapshot on connect, then applies domain events incrementally.
 * Pure reducer functions are shared with the server read model via @overdeck/contracts.
 */

import { create } from 'zustand'
import type {
  AgentSnapshot,
  BackendPane,
  DerivedIssueState,
  ChannelPermissionRequestSnapshot,
  DashboardSnapshot,
  DomainEvent,
  FeedRow,
  MemoryHealthSnapshot,
  MemoryObservation,
  MemoryStatus,
  ProjectCiSnapshot,
  ProjectDeploySnapshot,
  ShutdownSnapshot,
  ResetMarker,
  ResourceStats,
  RestartGateSnapshot,
  GitHubQuotaSnapshot,
  PlanUsageSnapshot,
} from '@overdeck/contracts'
import {
  type ReadModelState,
  INITIAL_READ_MODEL_STATE,
  MAX_ACTIVITY_ENTRIES,
  MAX_DIAGNOSTIC_ENTRIES,
  audienceOf,
  syncSnapshot as syncSnapshotShared,
  applyEvent as applyEventShared,
  applyEvents as applyEventsShared,
} from '@overdeck/contracts'
import { scheduleSnapshotCacheSave } from './snapshotCache'
import type { PermissionPromptView } from './permissionPromptView'
import { openingIssueTab, resolveIssueTab, type OpeningTabInput } from '../components/issue-detail/issueTabs'

// ─── State shape ──────────────────────────────────────────────────────────────

export type DrawerState = {
  issueId: string | null
  tab: string
  /**
   * PAN-6326: how `tab` was chosen when the rule chose it. `auto`: the opening-tab rule chose it;
   * the URL carries no tab. `pending`: the store was not bootstrapped at open, `tab` is the interim
   * `conversation`, and the rule has not run yet. Absent: the URL, a caller or a click named the
   * tab, and the URL carries it (D-9).
   */
  tabSource?: 'auto' | 'pending'
  // PAN-4717: fallback tracker URL for issues absent from the dashboard snapshot.
  trackerUrl?: string
  // Agent to select in the Conversation/Terminal panes (`?agent=` deep link).
  agentId?: string
}

export interface DashboardState extends ReadModelState {
  drawer: DrawerState
  tasksViewerIssueId: string | null
  prdViewerIssueId: string | null
  xbriefViewerIssueId: string | null
  /** Whether the initial snapshot has been loaded */
  bootstrapComplete: boolean
  /** ISO timestamp of the last received snapshot (used for freshness indicator) */
  snapshotTimestamp: string | null
}

export interface DashboardStore extends DashboardState {
  syncSnapshot(snapshot: DashboardSnapshot): void
  applyEvent(event: DomainEvent): void
  applyEvents(events: DomainEvent[]): void
  /**
   * Seed recentActivity with persisted entries fetched over HTTP at bootstrap.
   * The WS snapshot carries no activity history, so without this the feed only
   * shows events emitted while the page was connected — which silently hides
   * anything announced during boot (e.g. dashboard restart announcements,
   * which are emitted before any client can reconnect). Live entries already
   * in the store win on id collisions.
   */
  seedRecentActivity(entries: unknown[]): void
  /**
   * PAN-6732: replace the Activity feed rows with `GET /api/activity/feed`. `before` is
   * `activityFeedByKey` as it was when the request started: a row that changed, appeared or left
   * since then is newer than the response.
   */
  seedActivityFeed(rows: readonly FeedRow[], before: Readonly<Record<string, FeedRow>>): void
  openIssue(issueId: string, tab?: string, trackerUrl?: string): void
  openIssueFromRoute(issueId: string, parentPath: string, routePath: string): void
  closeIssue(): void
  openTasksViewer(issueId: string): void
  closeTasksViewer(): void
  openPrdViewer(issueId: string): void
  closePrdViewer(): void
  openXbriefViewer(issueId: string): void
  closeXbriefViewer(): void
  setDrawerTab(tab: string): void
  syncDrawerFromUrl(): void
  resolvePendingDrawerTab(): void
}

export type DashboardDomainEventListener = (events: readonly DomainEvent[]) => void

const dashboardDomainEventListeners = new Set<DashboardDomainEventListener>()

export function subscribeDashboardDomainEvents(listener: DashboardDomainEventListener): () => void {
  dashboardDomainEventListeners.add(listener)
  return () => dashboardDomainEventListeners.delete(listener)
}

function publishDashboardDomainEvents(events: readonly DomainEvent[]): void {
  if (events.length === 0) return
  for (const listener of dashboardDomainEventListeners) {
    try {
      listener(events)
    } catch (error) {
      console.error('[DashboardStore] domain event listener failed:', error)
    }
  }
}

// ─── Initial state ────────────────────────────────────────────────────────────

const initialState: DashboardState = {
  ...INITIAL_READ_MODEL_STATE,
  drawer: { issueId: null, tab: 'overview' },
  tasksViewerIssueId: null,
  prdViewerIssueId: null,
  xbriefViewerIssueId: null,
  bootstrapComplete: false,
  snapshotTimestamp: null,
}

// ─── Thin wrappers over shared reducers (add bootstrapComplete flag) ─────────

function syncSnapshot(state: DashboardState, snapshot: DashboardSnapshot): DashboardState {
  return {
    ...syncSnapshotShared(state, snapshot),
    drawer: state.drawer,
    tasksViewerIssueId: state.tasksViewerIssueId,
    prdViewerIssueId: state.prdViewerIssueId,
    xbriefViewerIssueId: state.xbriefViewerIssueId,
    bootstrapComplete: true,
    snapshotTimestamp: snapshot.timestamp,
  }
}

function applyEvent(state: DashboardState, event: DomainEvent): DashboardState {
  return {
    ...applyEventShared(state, event),
    drawer: state.drawer,
    tasksViewerIssueId: state.tasksViewerIssueId,
    prdViewerIssueId: state.prdViewerIssueId,
    xbriefViewerIssueId: state.xbriefViewerIssueId,
    bootstrapComplete: state.bootstrapComplete,
    snapshotTimestamp: state.snapshotTimestamp,
  }
}

function applyEvents(state: DashboardState, events: DomainEvent[]): DashboardState {
  return {
    ...applyEventsShared(state, events),
    drawer: state.drawer,
    tasksViewerIssueId: state.tasksViewerIssueId,
    prdViewerIssueId: state.prdViewerIssueId,
    xbriefViewerIssueId: state.xbriefViewerIssueId,
    bootstrapComplete: state.bootstrapComplete,
    snapshotTimestamp: state.snapshotTimestamp,
  }
}

// ─── Zustand store ────────────────────────────────────────────────────────────

function replaceDrawerUrl(drawer: DrawerState) {
  if (typeof window === 'undefined') return

  const url = new URL(window.location.href)
  if (drawer.issueId) {
    url.searchParams.set('issue', drawer.issueId)
    const named = drawer.tabSource !== 'auto' && drawer.tabSource !== 'pending'
    if (named) url.searchParams.set('tab', drawer.tab)
    else url.searchParams.delete('tab')
    if (drawer.agentId && named) url.searchParams.set('agent', drawer.agentId)
    else url.searchParams.delete('agent')
  } else {
    url.searchParams.delete('issue')
    url.searchParams.delete('tab')
    url.searchParams.delete('agent')
  }
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}

/** Choose the drawer's tab for an open with no usable named tab (PAN-6326). */
function openingDrawerFields(state: DashboardState, issueId: string): Pick<DrawerState, 'tab' | 'tabSource' | 'agentId'> {
  if (!state.bootstrapComplete) return { tab: 'conversation', tabSource: 'pending' }
  const opening = openingIssueTab(openingTabInputFor(state, issueId))
  return { tab: opening.value, tabSource: 'auto', ...(opening.agentId ? { agentId: opening.agentId } : {}) }
}

function readDrawerFromUrl(state: DashboardState): DrawerState {
  if (typeof window === 'undefined') return { issueId: null, tab: 'overview' }

  const params = new URLSearchParams(window.location.search)
  const agentId = params.get('agent')
  const issueId = params.get('issue')
  if (!issueId) return { issueId: null, tab: 'overview' }
  // A named, known ?tab= wins; otherwise the opening-tab rule chooses (PAN-6326).
  const named = resolveIssueTab(params.get('tab'))?.value
  const chosen = named ? { tab: named } : openingDrawerFields(state, issueId)
  // A URL `agent` wins over the rule's waiting agent.
  return { issueId, ...chosen, ...(agentId ? { agentId } : {}) }
}

let directIssueRoute: { parentPath: string; routePath: string } | null = null

export const useDashboardStore = create<DashboardStore>((set, get) => ({
  ...initialState,

  syncSnapshot: (snapshot) => {
    scheduleSnapshotCacheSave(snapshot)
    set((state) => syncSnapshot(state, snapshot))
  },

  applyEvent: (event) => {
    set((state) => applyEvent(state, event))
    publishDashboardDomainEvents([event])
  },

  applyEvents: (events) => {
    set((state) => applyEvents(state, events))
    publishDashboardDomainEvents(events)
  },

  seedRecentActivity: (entries) =>
    set((state) => {
      const byId = new Map<string, Record<string, unknown>>()
      // Live entries first so they win id collisions over the HTTP fetch.
      for (const entry of [
        ...(state.recentActivity as Array<Record<string, unknown>>),
        ...(state.diagnosticActivity as Array<Record<string, unknown>>),
        ...(entries as Array<Record<string, unknown>>),
      ]) {
        const id = typeof entry?.['id'] === 'string' ? (entry['id'] as string) : null
        if (id && !byId.has(id)) byId.set(id, entry)
      }
      const merged = [...byId.values()]
        .sort((a, b) => String(b['timestamp'] ?? '').localeCompare(String(a['timestamp'] ?? '')))
      return {
        recentActivity: merged.filter((row) => audienceOf(row) !== 'diagnostic').slice(0, MAX_ACTIVITY_ENTRIES),
        diagnosticActivity: merged.filter((row) => audienceOf(row) === 'diagnostic').slice(0, MAX_DIAGNOSTIC_ENTRIES),
      }
    }),

  seedActivityFeed: (rows, before) =>
    set((state) => {
      const next = Object.fromEntries(rows.map((row) => [row.key, row]))
      for (const key of new Set([...Object.keys(before), ...Object.keys(state.activityFeedByKey)])) {
        const live = state.activityFeedByKey[key]
        if (live === before[key]) continue
        if (live) next[key] = live
        else delete next[key]
      }
      return { activityFeedByKey: next }
    }),

  openIssue: (issueId, tab, trackerUrl) => {
    directIssueRoute = null
    const named = resolveIssueTab(tab)?.value
    const drawer: DrawerState = {
      issueId,
      ...(named ? { tab: named } : openingDrawerFields(get(), issueId)),
      ...(trackerUrl ? { trackerUrl } : {}),
    }
    replaceDrawerUrl(drawer)
    set({ drawer })
  },

  openIssueFromRoute: (issueId, parentPath, routePath) => {
    directIssueRoute = { parentPath, routePath }
    // A named, known ?tab= wins; otherwise the opening-tab rule chooses (PAN-6326).
    const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null
    const urlTab = params?.get('tab')
    const agentId = params?.get('agent')
    const named = resolveIssueTab(urlTab)?.value
    const chosen = named ? { tab: named } : openingDrawerFields(get(), issueId)
    set({ drawer: { issueId, ...chosen, ...(agentId ? { agentId } : {}) } })
  },

  closeIssue: () => {
    const drawer = { issueId: null, tab: 'overview' }
    if (typeof window !== 'undefined' && directIssueRoute?.routePath === window.location.pathname) {
      window.history.replaceState(null, '', directIssueRoute.parentPath)
      directIssueRoute = null
    } else {
      directIssueRoute = null
      replaceDrawerUrl(drawer)
    }
    set({ drawer })
  },

  openTasksViewer: (issueId) => set({ tasksViewerIssueId: issueId }),
  closeTasksViewer: () => set({ tasksViewerIssueId: null }),
  openPrdViewer: (issueId) => set({ prdViewerIssueId: issueId }),
  closePrdViewer: () => set({ prdViewerIssueId: null }),
  openXbriefViewer: (issueId) => set({ xbriefViewerIssueId: issueId }),
  closeXbriefViewer: () => set({ xbriefViewerIssueId: null }),

  setDrawerTab: (tab) =>
    set((state) => {
      const drawer: DrawerState = state.drawer.trackerUrl
        ? { issueId: state.drawer.issueId, tab, trackerUrl: state.drawer.trackerUrl }
        : { issueId: state.drawer.issueId, tab }
      if (state.drawer.agentId) drawer.agentId = state.drawer.agentId
      replaceDrawerUrl(drawer)
      return { drawer }
    }),

  syncDrawerFromUrl: () =>
    set((state) => {
      directIssueRoute = null
      const next = readDrawerFromUrl(state)
      const current = state.drawer
      // Same issue, and the URL names no tab: keep the tab already chosen for this open.
      const keep = next.issueId !== null && next.issueId === current.issueId
        && next.tabSource !== undefined && current.tabSource !== 'pending'
      return { drawer: keep ? current : next }
    }),

  resolvePendingDrawerTab: () =>
    set((state) => {
      const { drawer } = state
      if (!drawer.issueId || drawer.tabSource !== 'pending' || !state.bootstrapComplete) return {}
      const chosen = openingDrawerFields(state, drawer.issueId)
      return { drawer: { ...drawer, ...chosen, ...(drawer.agentId ? { agentId: drawer.agentId } : {}) } }
    }),
}))

// ─── Selector memoization helpers ─────────────────────────────────────────────
// Reducers use immutable updates, so we can cache derived arrays keyed by the
// source object reference. This prevents cascading re-renders when unrelated
// store slices change (e.g. an agent event should not re-render components
// that only consume issues).

function memoizeArraySelector<S, K extends keyof S, R>(
  key: K,
  derive: (slice: S[K]) => R,
): (s: S) => R {
  let lastSlice: S[K] | undefined
  let lastResult: R | undefined
  return (s: S) => {
    const slice = s[key]
    if (slice === lastSlice && lastResult !== undefined) {
      return lastResult
    }
    lastSlice = slice
    lastResult = derive(slice)
    return lastResult
  }
}

// ─── Selectors ────────────────────────────────────────────────────────────────

export const selectAgents = memoizeArraySelector<DashboardState, 'agentsById', AgentSnapshot[]>(
  'agentsById',
  (agents) => Object.values(agents),
)

const selectIssuesByIdentifierMap = memoizeArraySelector<DashboardState, 'issuesRaw', Map<string, Record<string, unknown>>>(
  'issuesRaw',
  (issues) => {
    const map = new Map<string, Record<string, unknown>>()
    for (const issue of issues as Array<Record<string, unknown>>) {
      const identifier = issue['identifier']
      if (typeof identifier === 'string') map.set(identifier.toLowerCase(), issue)
    }
    return map
  },
)

const selectAgentsByIssueIdMap = memoizeArraySelector<DashboardState, 'agentsById', Map<string, AgentSnapshot[]>>(
  'agentsById',
  (agents) => {
    const map = new Map<string, AgentSnapshot[]>()
    for (const agent of Object.values(agents)) {
      const key = agent.issueId?.toLowerCase()
      if (!key) continue
      const list = map.get(key)
      if (list) list.push(agent)
      else map.set(key, [agent])
    }
    return map
  },
)

const STOPPED_AGENT_STATUSES = new Set(['stopped', 'failed', 'dead', 'error', 'stuck'])

/** O(1) issue lookup by case-insensitive identifier (PAN-6446). */
export const selectIssueByIdentifier =
  (issueId: string) =>
  (s: DashboardState): Record<string, unknown> | undefined =>
    selectIssuesByIdentifierMap(s).get(issueId.toLowerCase())

/**
 * O(1) active-agent lookup (PAN-6446). Priority: a live agent, then the
 * canonical work agent `agent-<issue>` (MIN-865: the first stopped agent was
 * routinely the planning agent, which never has a resumable session), then
 * the first agent for the issue.
 */
export const selectActiveAgentForIssue =
  (issueId: string) =>
  (s: DashboardState): AgentSnapshot | undefined => {
    const key = issueId.toLowerCase()
    const agents = selectAgentsByIssueIdMap(s).get(key)
    if (!agents || agents.length === 0) return undefined
    const live = agents.find((agent) => !STOPPED_AGENT_STATUSES.has(agent.status))
    if (live) return live
    return agents.find((agent) => agent.id?.toLowerCase() === `agent-${key}`) ?? agents[0]
  }

export const selectAgentById =
  (id: string) =>
  (s: DashboardState): AgentSnapshot | undefined =>
    s.agentsById[id]

/**
 * PAN-1048 — selectSpecialistList retired. Consumers derive role-based lists
 * from `selectAgents` filtered by `agent.role` (review / test / ship).
 */
export const selectAgentsByRole =
  (role: 'review' | 'test' | 'ship' | 'work' | 'plan') =>
  (s: DashboardState): AgentSnapshot[] =>
    Object.values(s.agentsById).filter((a) => a.role === role)

export const selectDerivedIssueState =
  (issueId: string) =>
  (s: DashboardState): DerivedIssueState | undefined =>
    s.derivedIssueStateByIssueId[issueId]

/** React hook form of `selectDerivedIssueState` — the issue read model. */
export function useDerivedIssueState(issueId: string | null | undefined): DerivedIssueState | undefined {
  return useDashboardStore((s) => (issueId ? s.derivedIssueStateByIssueId[issueId] : undefined))
}

// PAN-6326: deliberately not `isEndedAgent` from `./agentConversation`. That module
// type-imports `ConversationList.tsx`, which imports this store, and madge counts type
// imports, so the import would add a cycle that `npm run lint:circular` rejects.
// Mirrors agentConversation.ts's own check, as useSessionOutcome.ts does.
const ENDED_AGENT_STATUSES = new Set(['stopped', 'dead', 'failed'])

/** The opening-tab rule's input from an issue's derived state and agents (PAN-6326). */
export function openingTabInputFrom(
  derived: DerivedIssueState | undefined,
  agents: ReadonlyArray<{ id: string; status: string; hasPendingQuestion?: boolean | undefined }>,
): OpeningTabInput {
  return {
    state: derived?.state ?? null,
    attention: derived?.attention ?? null,
    agents: agents.map((agent) => ({ id: agent.id, ended: ENDED_AGENT_STATUSES.has(agent.status), hasPendingQuestion: agent.hasPendingQuestion === true })),
  }
}

/** The opening-tab rule's input for one issue, read from a store state (PAN-6326). */
export function openingTabInputFor(state: DashboardState, issueId: string): OpeningTabInput {
  // The map is keyed by the tracker identifier; a route can carry another case (see WorkspacesSection.tsx line 53).
  const derived = state.derivedIssueStateByIssueId[issueId] ?? state.derivedIssueStateByIssueId[issueId.toUpperCase()]
  const wanted = issueId.toLowerCase()
  return openingTabInputFrom(derived, selectAgents(state).filter((agent) => agent.issueId?.toLowerCase() === wanted))
}

/** React hook form of `selectBackendPanes` — the issue's rows in the issue tree. */
export function useBackendPanes(issueId: string | null | undefined): BackendPane[] {
  return useDashboardStore(issueId ? selectBackendPanes(issueId) : selectNoPanes)
}

const EMPTY_PANES: BackendPane[] = []
const EMPTY_OBSERVATIONS: MemoryObservation[] = []
const EMPTY_RESET_MARKERS: ResetMarker[] = []

const selectNoPanes = (): BackendPane[] => EMPTY_PANES

/**
 * Last result per upper-cased issue id. PAN-4560: a pane event for another
 * issue replaces `backendPanesById`, so the selector keeps returning the same
 * array while this issue's panes are the same objects in the same order.
 * Otherwise every subscriber re-renders on every store set.
 */
const backendPanesCache = new Map<string, { byId: DashboardState['backendPanesById']; result: BackendPane[] }>()

function sameElements<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Every backend pane whose `issue` metadata token names this issue. */
export const selectBackendPanes =
  (issueId: string) =>
  (s: DashboardState): BackendPane[] => {
    const key = issueId.toUpperCase()
    const cached = backendPanesCache.get(key)
    if (cached && cached.byId === s.backendPanesById) return cached.result
    const filtered = Object.values(s.backendPanesById).filter((pane) => pane.issue?.toUpperCase() === key)
    if (cached && sameElements(cached.result, filtered)) {
      cached.byId = s.backendPanesById
      return cached.result
    }
    const result = filtered.length === 0 ? EMPTY_PANES : filtered
    backendPanesCache.set(key, { byId: s.backendPanesById, result })
    return result
  }

export const selectMemoryObservations =
  (issueId: string) =>
  (s: DashboardState): MemoryObservation[] =>
    s.observationsByIssueId[issueId] ?? EMPTY_OBSERVATIONS

export const selectMemoryStatus =
  (issueId: string) =>
  (s: DashboardState): MemoryStatus | undefined =>
    s.statusByIssueId[issueId]

export const selectMemoryHealth =
  (issueId: string) =>
  (s: DashboardState): MemoryHealthSnapshot | undefined =>
    s.healthByIssueId[issueId]

/**
 * The most recent failing memory-extraction health across all issues, or null.
 * Drives the Home "memory extraction is failing" warning so the operator learns
 * *why* observations stopped instead of staring at an empty feed. Picks the
 * newest failure by `updatedAt` so the surfaced cause is the freshest one.
 */
export const selectLatestMemoryFailure = (s: DashboardState): MemoryHealthSnapshot | null => {
  let latest: MemoryHealthSnapshot | null = null
  for (const health of Object.values(s.healthByIssueId)) {
    if (health.status !== 'failing') continue
    if (!latest || health.updatedAt > latest.updatedAt) latest = health
  }
  return latest
}

export const selectResetMarkersByScope =
  (scope: string, scopeId: string) =>
  (s: DashboardState): ResetMarker[] =>
    s.resetMarkersByScopeId[`${scope}:${scopeId}`] ?? EMPTY_RESET_MARKERS

export const selectChannelPermissionRequests = memoizeArraySelector<
  DashboardState,
  'channelPermissionRequestsById',
  ChannelPermissionRequestSnapshot[]
>(
  'channelPermissionRequestsById',
  (requestsById) =>
    Object.values(requestsById).sort((a, b) =>
      a.createdAt === b.createdAt ? a.requestId.localeCompare(b.requestId) : a.createdAt.localeCompare(b.createdAt),
    ),
)

/**
 * PAN-1520 — agents that have an outstanding AskUserQuestion the operator
 * can answer by clicking an option. Sorted by askedAt (oldest first).
 */
export const selectAgentsWithPendingAskUserQuestion = memoizeArraySelector<
  DashboardState,
  'agentsById',
  AgentSnapshot[]
>(
  'agentsById',
  (agentsById) =>
    Object.values(agentsById)
      .filter((a) => a.pendingAskUserQuestion != null)
      .sort((a, b) => {
        const aTime = a.pendingAskUserQuestion?.askedAt ?? ''
        const bTime = b.pendingAskUserQuestion?.askedAt ?? ''
        return aTime === bTime ? a.id.localeCompare(b.id) : aTime.localeCompare(bTime)
      }),
)

/**
 * PAN-1520 (FR-1) — agents with a pending ExitPlanMode plan payload, oldest
 * first. Feeds the PlanApprovalDialog the same way the AUQ selector feeds
 * AskUserQuestionDialog.
 */
export const selectAgentsWithPendingProposedPlan = memoizeArraySelector<
  DashboardState,
  'agentsById',
  AgentSnapshot[]
>(
  'agentsById',
  (agentsById) =>
    Object.values(agentsById)
      .filter((a) => a.pendingProposedPlan != null)
      .sort((a, b) => {
        const aTime = a.pendingProposedPlan?.askedAt ?? ''
        const bTime = b.pendingProposedPlan?.askedAt ?? ''
        return aTime === bTime ? a.id.localeCompare(b.id) : aTime.localeCompare(bTime)
      }),
)

/**
 * PAN-1520 (FR-6) — the ONE shared accessor for "does this agent have a
 * pending channel permission request?". Card-level surfaces combine this with
 * `isAwaitingInput(agent)` so a permission-only agent lights the same
 * indicator; deriving it per-component from the raw request map is what
 * caused the card/needs-you drift this fixes.
 */
export const selectPendingPermissionAgentIds = memoizeArraySelector<
  DashboardState,
  'channelPermissionRequestsById',
  ReadonlySet<string>
>(
  'channelPermissionRequestsById',
  (permsById) => new Set(Object.values(permsById ?? {}).map((p) => p.agentId)),
)

/**
 * PAN-1520 — a single agent-or-conversation subject that is blocked waiting on
 * the operator, across EVERY surface (AskUserQuestion, ExitPlanMode,
 * EnterPlanMode, session-resume, and PermissionRequest). This is what the
 * unified "Needs you" list and indicator consume so a dismissed plan-approval
 * or permission is recoverable, not just AskUserQuestions.
 *
 * `kinds` merges the agent's JSONL-derived `pendingInputKinds` (which the
 * enrichment poller owns) with `permissionRequest` derived from the SEPARATE
 * channel-permission event stream — they live in different store slices and the
 * enrichment event overwrites `pendingInputKinds` each poll, so the merge must
 * happen here at read time rather than being baked into one field server-side.
 * PAN-3051 adds the supervisor-era source for that same kind: the pane/runtime
 * detection's `hasPendingQuestion` + `pendingQuestionReason === 'tool_permission'`,
 * which is the only one that fires when the Channels bridge is off.
 */
/**
 * Which domain a pending decision came from. Agents and conversations are
 * genuinely separate planes (a conversation is not a row in the agents table),
 * and they deep-link to different routes — `/issues/:id` vs `/conv/:name` — so
 * any surface that navigates to a subject has to know which it is holding.
 */
export type PendingInputSource = 'agent' | 'conversation'

export interface PendingInputSubject {
  agentId: string
  /** Domain this subject came from, so consumers can route to it (PAN-3276). */
  source: PendingInputSource
  issueId?: string
  kinds: string[]
  /** AUQ payload when an AskUserQuestion is among the kinds (for the dialog). */
  pendingAskUserQuestion?: AgentSnapshot['pendingAskUserQuestion']
  /** Plan payload when an ExitPlanMode approval is among the kinds (FR-5 routing). */
  pendingProposedPlan?: AgentSnapshot['pendingProposedPlan']
  /** Outstanding permission requests for this agent (for routing/labels). */
  permissionRequestIds: string[]
  /** PAN-4278/PAN-4466 — "<agent> · <tool> · <next step>" for a conversation's terminal permission prompt. */
  permissionSummary?: string
  /** PAN-4466 — the command line to show under the summary. */
  permissionCommand?: string
  /**
   * PAN-6014 — where a pending permission prompt is answered: 'inline' from the
   * card in the conversation view, 'terminal' in the session's terminal. Absent
   * when no permission prompt is waiting. See lib/permissionPromptView.ts.
   */
  permissionView?: PermissionPromptView
  /** PAN-4466 — the conversation's title, for the Needs-you row label. */
  conversationTitle?: string
  /** Oldest blocking timestamp for stable ordering. */
  since: string
  /** The pending input prompt from the agent enrichment (for pending-input display). */
  pendingQuestionPrompt?: string
  /** The pending input reason from the agent enrichment (for classification). */
  pendingQuestionReason?: string
  /** PAN-4371 — advisory Jev reading of why a bare agentTurnEnded kind happened. */
  turnEndAssessment?: AgentSnapshot['turnEndAssessment']
}

function deriveMemo<S, A, B, R>(
  ka: (s: S) => A,
  kb: (s: S) => B,
  derive: (a: A, b: B) => R,
): (s: S) => R {
  let lastA: A | undefined
  let lastB: B | undefined
  let last: R | undefined
  return (s: S) => {
    const a = ka(s)
    const b = kb(s)
    if (a === lastA && b === lastB && last !== undefined) return last
    lastA = a
    lastB = b
    last = derive(a, b)
    return last
  }
}

/**
 * PAN-3051 — the supervisor-era evidence of an outstanding tool-permission
 * prompt. `channelPermissionRequestsById` is fed by the Claude Code Channels
 * bridge, which does not run when `experimental.claudeCodeChannelsMcp` is false
 * (the default now that the PTY supervisor is the primary transport). With
 * Channels off, that map is always empty and a permission prompt reached no
 * operator surface at all — agents sat frozen at `❯ Do you want to proceed?`
 * while the dashboard reported them healthy. The pane/runtime detection does see
 * the prompt and reports it as `pendingQuestionReason: 'tool_permission'`.
 *
 * Exported so the selector and the reopen router judge "still waiting" from the
 * same evidence; when they disagreed the operator was told the question was no
 * longer waiting while the agent was still parked on it.
 */
export function hasDetectedToolPermission(agent: AgentSnapshot | undefined): boolean {
  return agent?.hasPendingQuestion === true && agent.pendingQuestionReason === 'tool_permission'
}

export const selectPendingInputSubjects = deriveMemo<
  DashboardState,
  DashboardState['agentsById'],
  DashboardState['channelPermissionRequestsById'],
  PendingInputSubject[]
>(
  (s) => s.agentsById,
  (s) => s.channelPermissionRequestsById,
  (agentsById, permsById) => {
    const perms = Object.values(permsById ?? {})
    const permByAgent = new Map<string, ChannelPermissionRequestSnapshot[]>()
    for (const p of perms) {
      const list = permByAgent.get(p.agentId) ?? []
      list.push(p)
      permByAgent.set(p.agentId, list)
    }

    const subjects: PendingInputSubject[] = []
    for (const a of Object.values(agentsById)) {
      const jsonlKinds = a.pendingInputKinds ? [...a.pendingInputKinds] : []
      const agentPerms = permByAgent.get(a.id) ?? []
      const kinds = [...jsonlKinds]
      // PAN-3051 — the Channels map is one of TWO sources for this kind now; see
      // hasDetectedToolPermission above for why the supervisor-era detection has
      // to be read here as well.
      if ((agentPerms.length > 0 || hasDetectedToolPermission(a)) && !kinds.includes('permissionRequest')) {
        kinds.push('permissionRequest')
      }
      // PAN-1591 — "Needs you" must be ACTIONABLE. Require a concrete pending
      // surface (askUserQuestion / plan-mode / sessionResume / permissionRequest);
      // do NOT trust the fuzzy `hasPendingQuestion` superset bool here. That bool
      // is set by generic pane/runtime/fallback detections (reason 'other') that
      // add no kind, no count, and no answerable payload — e.g. a stopped agent
      // whose `resolution: needs_input` lingers forever, or a live pane-scan
      // false-positive. Those surfaced phantom "Waiting on your input" rows that
      // said "no longer waiting" the moment you clicked them. An actionable wait
      // always carries a kind, so `kinds.length > 0` is the precise signal.
      // The PAN-3051 read above is not a walk-back of that: it consults the bool
      // only in conjunction with the specific `tool_permission` reason, which
      // names a concrete answerable prompt, never the generic 'other' fallbacks
      // PAN-1591 was about.
      const waiting = kinds.length > 0
      if (!waiting) continue
      const since =
        a.pendingAskUserQuestion?.askedAt ??
        a.pendingProposedPlan?.askedAt ??
        agentPerms.map((p) => p.createdAt).sort()[0] ??
        a.approvalWaitingSince ??
        ''
      subjects.push({
        agentId: a.id,
        source: 'agent',
        issueId: a.issueId,
        kinds,
        pendingAskUserQuestion: a.pendingAskUserQuestion,
        pendingProposedPlan: a.pendingProposedPlan,
        permissionRequestIds: agentPerms.map((p) => p.requestId),
        // PAN-6014: a pane-detected prompt is never parsed, so it is answered in the terminal.
        // A Channels request has its own dialog and needs no terminal.
        ...(agentPerms.length === 0 && hasDetectedToolPermission(a) ? { permissionView: 'terminal' as const } : {}),
        since,
        pendingQuestionPrompt: a.pendingQuestionPrompt,
        pendingQuestionReason: a.pendingQuestionReason,
        turnEndAssessment: a.turnEndAssessment,
      })
    }
    subjects.sort((x, y) =>
      x.since === y.since ? x.agentId.localeCompare(y.agentId) : x.since.localeCompare(y.since),
    )
    return subjects
  },
)

/**
 * Issues the forge says are mergeable now — approved, checks green, `mergeable`
 * true (FR-9). Sorted by issue id so the queue reads stably.
 */
export const selectAwaitingMerge = memoizeArraySelector<DashboardState, 'derivedIssueStateByIssueId', DerivedIssueState[]>(
  'derivedIssueStateByIssueId',
  (byId) =>
    Object.values(byId)
      .filter((issue) => issue.state === 'ready')
      .sort((a, b) => a.issueId.localeCompare(b.issueId)),
)

/**
 * Issues with an open PR the forge will not merge — red checks or a conflict.
 */
export const selectBlockedFromMerge = memoizeArraySelector<DashboardState, 'derivedIssueStateByIssueId', DerivedIssueState[]>(
  'derivedIssueStateByIssueId',
  (byId) =>
    Object.values(byId)
      .filter((issue) => !!issue.pr && issue.state !== 'merged' && issue.state !== 'closed'
        && (issue.pr.checks === 'red' || issue.pr.mergeable === false))
      .sort((a, b) => a.issueId.localeCompare(b.issueId)),
)

/**
 * Open pull requests that are not yet ready to merge — shown on the Awaiting
 * Merge page so the operator can review early.
 */
export const selectOpenMergeRequests = memoizeArraySelector<DashboardState, 'derivedIssueStateByIssueId', DerivedIssueState[]>(
  'derivedIssueStateByIssueId',
  (byId) =>
    Object.values(byId)
      .filter((issue) => !!issue.pr && issue.state !== 'ready' && issue.state !== 'merged' && issue.state !== 'closed')
      .sort((a, b) => a.issueId.localeCompare(b.issueId)),
)

const EMPTY_STRING_ARRAY: string[] = []

export const selectAgentOutput =
  (agentId: string) =>
  (s: DashboardState): string[] =>
    s.agentOutputById[agentId] ?? EMPTY_STRING_ARRAY

export const selectIsBootstrapped = (s: DashboardState): boolean => s.bootstrapComplete

export const selectDashboardLifecycle = (s: DashboardState) => s.dashboardLifecycle

export const selectScanProgress = (s: DashboardState) => s.scanProgress

export const selectProjectCi = (projectKey: string) =>
  (s: DashboardState): ProjectCiSnapshot | undefined => s.ciByProjectKey[projectKey]

/** PAN-3751 — the project's in-flight deploy, pushed by `project.deploy_changed`. */
export const selectProjectDeploy = (projectKey: string) =>
  (s: DashboardState): ProjectDeploySnapshot | undefined => s.deployByProjectKey[projectKey]

/** PAN-5342 — the safe-shutdown drain, pushed by `system.shutdown_changed`; null when none runs. */
export const selectShutdown = (s: DashboardState): ShutdownSnapshot | null => s.shutdown

/**
 * PAN-3729 — the voluntary-restart approval gate, delivered by the snapshot on
 * connect and by `restart_gate.changed` events after that. Null until the
 * server's gate first reports.
 */
export const selectRestartGate = (s: DashboardState): RestartGateSnapshot | null => s.restartGate

/**
 * PAN-4264 — the GitHub API quota view, delivered by the snapshot on connect
 * and by `github_quota.changed` events after that. Null until the server's
 * publisher first reports (and always on a peer dashboard).
 */
export const selectGitHubQuota = (s: DashboardState): GitHubQuotaSnapshot | null => s.githubQuota

/**
 * PAN-6054 — subscription plan usage, delivered by the snapshot on connect
 * and by `plan_usage.changed` events after that. Null until the server's
 * plan-usage service first reports.
 */
export const selectPlanUsage = (s: DashboardState): PlanUsageSnapshot | null => s.planUsage

export const selectResources = (s: DashboardState): ResourceStats | null => s.resources

export const selectIssues = (s: DashboardState): unknown[] => s.issuesRaw

const selectIssuesIncludingCompleted = (s: DashboardState): unknown[] => s.issuesRaw

// Only filter out canceled issues here. Done issues flow through to
// groupByStatus() which handles closed-out label filtering separately.
// "Include closed-out" controls the closed-out label, not the Done column.
const selectIssuesExcludingCanceled = memoizeArraySelector<DashboardState, 'issuesRaw', unknown[]>(
  'issuesRaw',
  (issues) =>
    (issues as Array<Record<string, unknown>>).filter(
      (i) => i['state'] !== 'canceled' && i['canonicalStatus'] !== 'canceled',
    ),
)

/** PAN-6446: returns module-level selectors, so the derived array survives re-renders. */
export const selectIssuesByCycle = (_cycle: string, includeCompleted: boolean) =>
  includeCompleted ? selectIssuesIncludingCompleted : selectIssuesExcludingCanceled

// ─── Debug / test hook ────────────────────────────────────────────────────────

if (typeof window !== 'undefined') {
  (window as unknown as { useDashboardStore?: typeof useDashboardStore }).useDashboardStore = useDashboardStore
}

// ─── Export pure functions for testing ────────────────────────────────────────

export { syncSnapshot as syncSnapshotReducer, applyEvent as applyEventReducer, applyEvents as applyEventsReducer }
