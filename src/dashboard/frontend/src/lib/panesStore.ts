/**
 * panesStore — per-workspace Stage pane state for the Command Deck (PAN-1549).
 *
 * The Stage replaces the single-pane Zone C with a persistent PaneBar of tabs.
 * Each workspace opens on a permanent, unclosable HOME pane; the user opens
 * additional panes that persist independently per workspace.
 *
 * PAN-5343 H-D15: the All projects deck is Home-less. It hydrates without a
 * HOME pane, may close its last pane, and then has no active pane.
 *
 * Like `lib/commandDeckSelection.ts`, this is a sibling Zustand store kept out
 * of the event-sourced `lib/store.ts` so local UI pane state never entangles
 * with the contracts-shared event reducers. State persists to localStorage
 * under `pan-panes:{workspaceId}` and `pan-active-pane:{workspaceId}`.
 */

import type { BrowserTabOwner, ImpactInputs, RuntimeName } from '@overdeck/contracts'
import { create } from 'zustand'
import { closeBrowserTab, listOwnerTabs } from './browserTabsApi'
import { ALL_PROJECTS_KEY } from './deckKeys'
import { currentDeckHistoryMode, publishPaneNavigation } from './deckHistory'

export type WorkspaceId = string
export type PaneId = string

export type PaneType =
  | 'home'
  | 'issue'
  | 'agent'
  | 'terminal'
  | 'files'
  | 'commits'
  | 'plan'
  | 'docs'
  | 'browser'
  | 'editor'
  | 'code'
  | 'wiki'
  | 'timelapse'
  | 'arch-map'

/** An indexed session that no conversation row owns, opened from a search hit (PAN-2649). */
export interface UnregisteredSession {
  /** Null when the search could not tell. */
  harness: RuntimeName | null
}

export interface WorkspacePane {
  paneId: PaneId
  paneType: PaneType
  label: string
  createdAt: number
  /** true for the HOME pane — it is synthesized and cannot be closed. */
  isPermanent?: boolean
  // issue pane — an issue tab opened inside a project-scoped deck (PAN-1561)
  issueId?: string
  // agent id backing an issue-scoped pane (PAN-1561)
  agentId?: string
  // agent pane
  conversationId?: string
  agentType?: string
  isRunning?: boolean
  viewMode?: 'conversation' | 'terminal' | 'findings'
  targetMessageId?: string
  targetMessageIndex?: number
  targetMessageNonce?: number
  // bare subagent id whose transcript the message target points into (PAN-3982)
  targetSubagentId?: string
  /** Set when `conversationId` is such a session's id: the pane shows it read-only instead of waiting for a row. */
  unregisteredSession?: UnregisteredSession
  // terminal pane
  terminalId?: string | null
  // files / commits pane
  fileBrowserScopePath?: string
  fileBrowserInitialQuery?: string
  // docs pane
  docFilePath?: string
  // browser pane
  browserInitialUrl?: string
  /** Who the shown tab belongs to (PAN-6038 D-11); absent = floating (every pane before P2). */
  browserOwner?: BrowserTabOwner
  /** The server tab this pane streams, written back once a tab is attached or opened. */
  browserTabId?: string
  /**
   * PAN-6039: the pane shows only `browserTabId` (no tab strip) — "Move to its own pane". A
   * pinned pane is never the owner's one pane, so opening the owner's browser adds or focuses
   * another.
   */
  browserPinnedTab?: boolean
  // editor pane (PAN-3260) — absolute path of the file being edited
  editorFilePath?: string
  // editor pane (PAN-4658) — the conversation whose composer receives citations
  // from this pane's Preview; absent = Preview offers no Cite.
  citeConversationName?: string
  // files (explorer) and code panes (PAN-5183, PAN-5186)
  explorerRootId?: string
  explorerPath?: string
  // code pane: a reusable single-click tab, one per root; italic label (PAN-5187)
  explorerPreview?: boolean
  // code pane: a full commit id — a read-only tab on that commit's version of the
  // file, separate from the (root, path) working-copy tab (PAN-6706)
  explorerRef?: string
  // code pane reveal target, set by content search; the nonce re-triggers a
  // reveal of the same line (same pattern as targetMessageNonce)
  explorerRevealLine?: number
  explorerRevealColumn?: number
  explorerRevealNonce?: number
  // code pane: the view shown; absent = the file's default (PAN-6389)
  explorerView?: 'edit' | 'preview'
  // code pane: the heading slug the Preview scrolls to; explorerRevealNonce re-triggers it (PAN-6389)
  explorerRevealSlug?: string
  // wiki pane (PAN-6388): the wiki's explorer root, its folder inside that root, the page shown
  wikiRootId?: string
  wikiBasePath?: string
  wikiKind?: 'karpathy' | 'okf'
  // true when the wiki is the project's configured OKF bundle (PAN-6405)
  wikiBundle?: boolean
  wikiPath?: string
  // heading to scroll to; the nonce re-triggers the same heading
  wikiFragment?: string
  wikiNonce?: number
  // timelapse pane (PAN-6669): the target (a registered project key or a workspace
  // registry id) and the explorer root its files open in
  timelapseKind?: 'project' | 'workspace'
  timelapseId?: string
  timelapseRootId?: string
  // architecture map pane (PAN-6725): the registered project key, the map (null = the project's default map), the impact inputs
  archMapProjectKey?: string
  archMapName?: string | null
  archMapInputs?: ImpactInputs
}

/** Fields a caller supplies when opening a pane; paneId/createdAt are generated. */
export type PaneSpec = Omit<WorkspacePane, 'paneId' | 'createdAt'>

export interface PanesState {
  /** Map of workspaceId → ordered panes (HOME always first, except in a Home-less deck). */
  panesByWorkspace: Record<WorkspaceId, WorkspacePane[]>
  /** Map of workspaceId → active pane id. */
  activePaneByWorkspace: Record<WorkspaceId, PaneId>
}

export interface PanesStore extends PanesState {
  /**
   * Ensure a workspace has a HOME pane. Hydrates from localStorage on first
   * access; synthesizes a HOME-only state when storage is empty or corrupt.
   * Idempotent — safe to call on every render.
   */
  ensureHome(workspaceId: WorkspaceId): void
  /** Open a new pane and make it active. Returns the generated paneId. */
  addPane(workspaceId: WorkspaceId, spec: PaneSpec): PaneId
  /** Close a pane. Refuses to close the HOME pane. Active falls back to HOME. */
  closePane(workspaceId: WorkspaceId, paneId: PaneId): void
  /** Focus a pane (no-op if it does not exist in the workspace). */
  setActivePane(workspaceId: WorkspaceId, paneId: PaneId): void
  /** Patch fields on an existing pane (e.g. isRunning, viewMode, label). */
  updatePane(workspaceId: WorkspaceId, paneId: PaneId, patch: Partial<WorkspacePane>): void
}

// ─── localStorage persistence (mc-*/pan-* convention, try/catch-guarded) ───────

const panesKey = (workspaceId: WorkspaceId): string => `pan-panes:${workspaceId}`
const activeKey = (workspaceId: WorkspaceId): string => `pan-active-pane:${workspaceId}`

function generatePaneId(): PaneId {
  try {
    return crypto.randomUUID()
  } catch {
    return `pane-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
  }
}

function makeHomePane(): WorkspacePane {
  return {
    paneId: generatePaneId(),
    paneType: 'home',
    label: 'Home',
    createdAt: Date.now(),
    isPermanent: true,
  }
}

function isValidPane(value: unknown): value is WorkspacePane {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Record<string, unknown>
  return (
    typeof p.paneId === 'string' &&
    typeof p.paneType === 'string' &&
    typeof p.label === 'string' &&
    typeof p.createdAt === 'number'
  )
}

/** PAN-5343 H-D15: a deck with no HOME pane (the All projects deck). */
const isHomeless = (workspaceId: WorkspaceId): boolean => workspaceId === ALL_PROJECTS_KEY

/**
 * Read panes for a workspace from localStorage. Returns null when storage is
 * absent or corrupt so the caller can degrade to a synthesized HOME pane.
 * Guarantees exactly one HOME pane at the front when it returns an array.
 * A Home-less deck drops any HOME pane and returns the rest, `[]` when
 * storage is absent or corrupt (never null).
 */
function readPanes(workspaceId: WorkspaceId): WorkspacePane[] | null {
  if (isHomeless(workspaceId)) return readStoredPanes(workspaceId)?.filter((p) => p.paneType !== 'home') ?? []
  const panes = readStoredPanes(workspaceId)
  if (!panes || panes.length === 0) return null
  // Normalize to exactly one HOME pane at the front.
  const homes = panes.filter((p) => p.paneType === 'home')
  const rest = panes.filter((p) => p.paneType !== 'home')
  const home = homes[0] ?? makeHomePane()
  home.isPermanent = true
  return [home, ...rest]
}

function readStoredPanes(workspaceId: WorkspaceId): WorkspacePane[] | null {
  let parsed: unknown
  try {
    const raw = localStorage.getItem(panesKey(workspaceId))
    if (!raw) return null
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  return parsed.filter(isValidPane)
}

/** One stored pane of a deck, read straight from localStorage without loading the deck (PAN-6387). */
export function readStoredPane(workspaceId: WorkspaceId, paneId: PaneId): WorkspacePane | null {
  return readStoredPanes(workspaceId)?.find((p) => p.paneId === paneId) ?? null
}

function readActive(workspaceId: WorkspaceId): PaneId | null {
  try {
    return localStorage.getItem(activeKey(workspaceId))
  } catch {
    return null
  }
}

function persist(workspaceId: WorkspaceId, panes: WorkspacePane[], activeId: PaneId | null): void {
  try {
    localStorage.setItem(panesKey(workspaceId), JSON.stringify(panes))
    // Guard against writing the literal string "undefined", which would hydrate
    // as a truthy-but-invalid active id and force an unexpected HOME fallback.
    // A Home-less deck with no panes has no active id: remove the stored one.
    if (activeId) localStorage.setItem(activeKey(workspaceId), activeId)
    else localStorage.removeItem(activeKey(workspaceId))
  } catch {
    /* ignore — persistence is best-effort */
  }
}

// ─── Debounced persistence ───────────────────────────────────────────────────
// localStorage writes are synchronous and block the UI thread. setActivePane
// fires on every tab click / ⌘1–9, so we coalesce writes into a single async
// flush instead of serializing + writing on every pane mutation.

const persistPending = new Map<WorkspaceId, { panes: WorkspacePane[]; activeId: PaneId | null }>()
let persistTimer: ReturnType<typeof setTimeout> | null = null

function flushPending(): void {
  persistTimer = null
  for (const [workspaceId, { panes, activeId }] of persistPending) {
    persist(workspaceId, panes, activeId)
  }
  persistPending.clear()
}

function schedulePersist(workspaceId: WorkspaceId, panes: WorkspacePane[], activeId: PaneId | null): void {
  persistPending.set(workspaceId, { panes, activeId })
  if (persistTimer == null) persistTimer = setTimeout(flushPending, 0)
}

/**
 * Close every agent pane bound to a conversation, across ALL workspaces —
 * used when a conversation is archived so its tab does not linger (or
 * resurrect from persistence when another deck is opened later). Hydrated
 * workspaces go through closePane; workspaces not hydrated this session are
 * swept directly in localStorage under the same key convention.
 */
export function closeConversationPanes(conversationId: string): void {
  const store = usePanesStore.getState()
  const hydrated = new Set<string>()
  for (const [workspaceId, panes] of Object.entries(store.panesByWorkspace)) {
    hydrated.add(workspaceId)
    for (const pane of panes) {
      if (pane.paneType === 'agent' && pane.conversationId === conversationId) {
        store.closePane(workspaceId, pane.paneId)
      } else if (pane.paneType === 'editor' && pane.citeConversationName === conversationId) {
        store.updatePane(workspaceId, pane.paneId, { citeConversationName: undefined })
      }
    }
  }
  try {
    const prefix = 'pan-panes:'
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(prefix) || hydrated.has(key.slice(prefix.length))) continue
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
      if (!Array.isArray(parsed)) continue
      const panes = parsed.filter(isValidPane)
      const kept = panes.filter((p) => !(p.paneType === 'agent' && p.conversationId === conversationId))
      const cleared = kept.map((p) => {
        if (p.paneType !== 'editor' || p.citeConversationName !== conversationId) return p
        const { citeConversationName: _drop, ...rest } = p
        return rest
      })
      if (kept.length !== panes.length || cleared.some((p, i) => p !== kept[i])) {
        localStorage.setItem(key, JSON.stringify(cleared))
      }
    }
  } catch {
    /* ignore — persistence is best-effort */
  }
}

/** Synchronously flush any pending persistence (used by tests and unload). */
export function flushPanesPersistence(): void {
  if (persistTimer != null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  flushPending()
}

// Flush any debounced write if the page closes within the same tick as a mutation.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushPanesPersistence)
}

// ─── LRU workspace eviction ──────────────────────────────────────────────────
// A long-lived dashboard session can browse hundreds of issues; cap the
// in-memory workspace state so it cannot grow unbounded. Evicted workspaces
// keep their localStorage and rehydrate on next access.

const MAX_WORKSPACES = 50
const accessOrder: WorkspaceId[] = [] // most-recently accessed first

function touchWorkspace(workspaceId: WorkspaceId): void {
  const i = accessOrder.indexOf(workspaceId)
  if (i !== -1) accessOrder.splice(i, 1)
  accessOrder.unshift(workspaceId)
}

/**
 * Pick a valid active id: keep `preferred` if it exists, else fall back to
 * HOME (or the first pane). Null only when there are no panes, which happens
 * only in a Home-less deck.
 */
function resolveActiveId(panes: WorkspacePane[], preferred: PaneId | null): PaneId | null {
  if (preferred && panes.some((p) => p.paneId === preferred)) return preferred
  const home = panes.find((p) => p.paneType === 'home') ?? panes[0]
  return home?.paneId ?? null
}

/** Set a workspace's active id, deleting the entry when there is none. */
function withActive(
  map: Record<WorkspaceId, PaneId>,
  workspaceId: WorkspaceId,
  activeId: PaneId | null,
): Record<WorkspaceId, PaneId> {
  if (activeId) return { ...map, [workspaceId]: activeId }
  const { [workspaceId]: _dropped, ...rest } = map
  return rest
}

// ─── Store ─────────────────────────────────────────────────────────────────────

const initialState: PanesState = {
  panesByWorkspace: {},
  activePaneByWorkspace: {},
}

export const usePanesStore = create<PanesStore>((set, get) => ({
  ...initialState,

  ensureHome: (workspaceId) => {
    touchWorkspace(workspaceId)
    const state = get()
    // Already loaded into memory — just guarantee a valid active id.
    if (workspaceId in state.panesByWorkspace) {
      const panes = state.panesByWorkspace[workspaceId]
      const activeId = resolveActiveId(panes, state.activePaneByWorkspace[workspaceId] ?? null)
      if (activeId !== (state.activePaneByWorkspace[workspaceId] ?? null)) {
        set((s) => ({
          activePaneByWorkspace: withActive(s.activePaneByWorkspace, workspaceId, activeId),
        }))
        schedulePersist(workspaceId, panes, activeId)
      }
      return
    }
    // First access — hydrate from storage, else synthesize HOME-only (a
    // Home-less deck hydrates to its stored panes, possibly none).
    const hydrated = readPanes(workspaceId)
    const panes = hydrated ?? [makeHomePane()]
    const activeId = resolveActiveId(panes, readActive(workspaceId))
    set((s) => {
      const panesByWorkspace = { ...s.panesByWorkspace, [workspaceId]: panes }
      const activePaneByWorkspace = withActive(s.activePaneByWorkspace, workspaceId, activeId)
      // Evict least-recently-used workspaces beyond the cap (memory only;
      // localStorage is retained so they rehydrate on next access).
      while (accessOrder.length > MAX_WORKSPACES) {
        const evicted = accessOrder.pop()
        if (evicted && evicted !== workspaceId) {
          delete panesByWorkspace[evicted]
          delete activePaneByWorkspace[evicted]
        }
      }
      return { panesByWorkspace, activePaneByWorkspace }
    })
    schedulePersist(workspaceId, panes, activeId)
  },

  addPane: (workspaceId, spec) => {
    // A Home-less deck not yet in memory hydrates from storage first, so its
    // stored panes are kept (and de-duplicated against) instead of replaced.
    if (isHomeless(workspaceId) && !(workspaceId in get().panesByWorkspace)) get().ensureHome(workspaceId)
    touchWorkspace(workspaceId)
    const previous = get().panesByWorkspace[workspaceId]?.find(p => p.paneId === get().activePaneByWorkspace[workspaceId])
    // By default, opening a pane that already exists focuses it, so that a click
    // does not fill the deck with copies (PAN-1561). Agent panes key on the conversation; issue tabs on the issue;
    // the issue-scoped singleton panes (files/commits/plan/docs) key on
    // (type, issueId) so each issue gets at most one. Browser panes of a
    // conversation or an issue key on that owner (PAN-6038 D-11); floating ones
    // are exempt — several are legitimate.
    // Explorer panes key on their root, code panes on (root, path, ref) — a
    // commit tab (PAN-6706) is a separate pane from the working-copy tab of
    // the same (root, path). Wiki panes key on (root, base path): one tab
    // per wiki (PAN-6388 D4). Timelapse panes key on their target (PAN-6669).
    // Architecture map panes key on (project, map); a spec with inputs replaces the tab's inputs (PAN-6725 D-5).
    const SINGLETON_TYPES: PaneType[] = ['commits', 'plan', 'docs']
    const existingPanes = get().panesByWorkspace[workspaceId] ?? []
    const dup = existingPanes.find(
      (p) =>
        (spec.paneType === 'agent' && p.paneType === 'agent' && !!spec.conversationId && p.conversationId === spec.conversationId) ||
        (spec.paneType === 'issue' && p.paneType === 'issue' && !!spec.issueId && p.issueId === spec.issueId) ||
        (SINGLETON_TYPES.includes(spec.paneType) && p.paneType === spec.paneType && p.issueId === spec.issueId) ||
        (spec.paneType === 'browser' && p.paneType === 'browser' && !spec.browserPinnedTab && !p.browserPinnedTab &&
          sameOwnedBrowser(spec.browserOwner, p.browserOwner)) ||
        (spec.paneType === 'wiki' && p.paneType === 'wiki' && !!spec.wikiRootId &&
          p.wikiRootId === spec.wikiRootId && (p.wikiBasePath ?? '') === (spec.wikiBasePath ?? '')) ||
        (spec.paneType === 'timelapse' && p.paneType === 'timelapse' && !!spec.timelapseId &&
          p.timelapseKind === spec.timelapseKind && p.timelapseId === spec.timelapseId) ||
        (spec.paneType === 'arch-map' && p.paneType === 'arch-map' && !!spec.archMapProjectKey &&
          p.archMapProjectKey === spec.archMapProjectKey && (p.archMapName ?? null) === (spec.archMapName ?? null)) ||
        (spec.paneType === 'files' && p.paneType === 'files' && !!spec.explorerRootId && p.explorerRootId === spec.explorerRootId) ||
        (spec.paneType === 'code' && p.paneType === 'code' && !!spec.explorerRootId && !!spec.explorerPath &&
          p.explorerRootId === spec.explorerRootId && p.explorerPath === spec.explorerPath &&
          (p.explorerRef ?? null) === (spec.explorerRef ?? null)),
    )
    if (dup) {
      // PAN-6725 D-5: an architecture map opener with inputs replaces the tab's inputs.
      const nextInputs = spec.paneType === 'arch-map' ? spec.archMapInputs : undefined
      const panes = nextInputs
        ? existingPanes.map((p) => (p.paneId === dup.paneId ? { ...p, archMapInputs: nextInputs } : p))
        : existingPanes
      set((s) => ({
        ...(nextInputs ? { panesByWorkspace: { ...s.panesByWorkspace, [workspaceId]: panes } } : {}),
        activePaneByWorkspace: { ...s.activePaneByWorkspace, [workspaceId]: dup.paneId },
      }))
      schedulePersist(workspaceId, panes, dup.paneId)
      publishPaneNavigation(workspaceId, dup, previous)
      return dup.paneId
    }
    const paneId = generatePaneId()
    // PAN-6039 D-18: a new floating browser pane owns a tab group named after itself.
    const floatingGroup =
      spec.paneType === 'browser' && (spec.browserOwner?.kind ?? 'floating') === 'floating' &&
      (spec.browserOwner?.kind !== 'floating' || spec.browserOwner.group === undefined)
    const newPane: WorkspacePane = {
      ...spec,
      ...(floatingGroup ? { browserOwner: { kind: 'floating', group: paneId } } : {}),
      paneId,
      createdAt: Date.now(),
    }
    set((s) => {
      const existing = s.panesByWorkspace[workspaceId] ?? [makeHomePane()]
      const panes = [...existing, newPane]
      schedulePersist(workspaceId, panes, paneId)
      return {
        panesByWorkspace: { ...s.panesByWorkspace, [workspaceId]: panes },
        activePaneByWorkspace: { ...s.activePaneByWorkspace, [workspaceId]: paneId },
      }
    })
    publishPaneNavigation(workspaceId, newPane, previous)
    return paneId
  },

  closePane: (workspaceId, paneId) => {
    const previous = get().panesByWorkspace[workspaceId]?.find(p => p.paneId === get().activePaneByWorkspace[workspaceId])
    set((s) => {
      const existing = s.panesByWorkspace[workspaceId]
      if (!existing) return s
      const target = existing.find((p) => p.paneId === paneId)
      // Refuse to close HOME / permanent panes. A Home-less deck may close its
      // last pane; it then has no active pane.
      if (!target || target.isPermanent || target.paneType === 'home') return s
      // D-12: a floating tab would otherwise linger with no way back; owned tabs outlive their pane.
      // PAN-6039 D-18: a floating pane closes its whole tab group; a pinned pane's tab stays in its group.
      if (target.paneType === 'browser' && (target.browserOwner?.kind ?? 'floating') === 'floating' && !target.browserPinnedTab) {
        closeFloatingTabs(target)
      }
      const panes = existing.filter((p) => p.paneId !== paneId)
      const activeId = resolveActiveId(panes, s.activePaneByWorkspace[workspaceId] ?? null)
      schedulePersist(workspaceId, panes, activeId)
      return {
        panesByWorkspace: { ...s.panesByWorkspace, [workspaceId]: panes },
        activePaneByWorkspace: withActive(s.activePaneByWorkspace, workspaceId, activeId),
      }
    })
    const next = get().panesByWorkspace[workspaceId]?.find(p => p.paneId === get().activePaneByWorkspace[workspaceId])
    publishPaneNavigation(workspaceId, next, previous, currentDeckHistoryMode() === 'restore' ? 'restore' : 'replace')
  },

  setActivePane: (workspaceId, paneId) => {
    const previous = get().panesByWorkspace[workspaceId]?.find(p => p.paneId === get().activePaneByWorkspace[workspaceId])
    touchWorkspace(workspaceId)
    set((s) => {
      const panes = s.panesByWorkspace[workspaceId]
      if (!panes || !panes.some((p) => p.paneId === paneId)) return s
      schedulePersist(workspaceId, panes, paneId)
      return {
        activePaneByWorkspace: { ...s.activePaneByWorkspace, [workspaceId]: paneId },
      }
    })
    const next = get().panesByWorkspace[workspaceId]?.find(p => p.paneId === get().activePaneByWorkspace[workspaceId])
    publishPaneNavigation(workspaceId, next, previous)
  },

  updatePane: (workspaceId, paneId, patch) => {
    const previous = get().panesByWorkspace[workspaceId]?.find(p => p.paneId === get().activePaneByWorkspace[workspaceId])
    set((s) => {
      const existing = s.panesByWorkspace[workspaceId]
      if (!existing || !existing.some((p) => p.paneId === paneId)) return s
      const panes = existing.map((p) =>
        p.paneId === paneId ? { ...p, ...patch, paneId: p.paneId } : p,
      )
      // Resolve defensively so persistence never receives an undefined active id.
      const activeId = resolveActiveId(panes, s.activePaneByWorkspace[workspaceId] ?? null)
      schedulePersist(workspaceId, panes, activeId)
      return { panesByWorkspace: { ...s.panesByWorkspace, [workspaceId]: panes } }
    })
    if (patch.viewMode !== undefined) {
      const next = get().panesByWorkspace[workspaceId]?.find(p => p.paneId === get().activePaneByWorkspace[workspaceId])
      publishPaneNavigation(workspaceId, next, previous)
    }
  },
}))

/** Closes a floating browser pane's tabs: its group's tabs, or the one tab of a pane from before P3. */
function closeFloatingTabs(pane: WorkspacePane): void {
  const owner = pane.browserOwner
  const group = owner?.kind === 'floating' ? owner.group : undefined
  if (owner && group !== undefined) {
    void listOwnerTabs(owner)
      .then((tabs) => Promise.all(tabs.map((tab) => closeBrowserTab(tab.tabId).catch(() => undefined))))
      .catch(() => undefined)
    return
  }
  if (pane.browserTabId) void closeBrowserTab(pane.browserTabId).catch(() => undefined)
}

/** Whether two browser owners name the same conversation or issue (floating panes never match). */
export function sameOwnedBrowser(left: BrowserTabOwner | undefined, right: BrowserTabOwner | undefined): boolean {
  if (!left || !right) return false
  if (left.kind === 'conversation' && right.kind === 'conversation') return left.name === right.name
  if (left.kind === 'issue' && right.kind === 'issue') return left.issueId.toUpperCase() === right.issueId.toUpperCase()
  return false
}

/**
 * Opens a browser pane for an owner in a deck, or focuses the one already open for that
 * conversation or issue (PAN-6038 D-11). Returns the pane id.
 */
/** PAN-6047: `tabId` shows that tab of the owner (one opened on its machine, D-24), in the owner's pane when one is open. */
export function openBrowserPane(deckKey: WorkspaceId, owner: BrowserTabOwner, url?: string, tabId?: string): PaneId {
  const store = usePanesStore.getState()
  const paneId = store.addPane(deckKey, {
    paneType: 'browser',
    label: 'Browser',
    browserOwner: owner,
    ...(url ? { browserInitialUrl: url } : {}),
    ...(tabId ? { browserTabId: tabId } : {}),
  })
  if (tabId) store.updatePane(deckKey, paneId, { browserTabId: tabId })
  return paneId
}

// ─── Selectors ──────────────────────────────────────────────────────────────────

/** Stable empty array so absent-workspace selectors keep a constant reference
 * (avoids React's useSyncExternalStore "getSnapshot should be cached" loop). */
const EMPTY_PANES: readonly WorkspacePane[] = []

/** Panes for a workspace (empty until `ensureHome` runs). */
export const selectPanesForWorkspace =
  (workspaceId: WorkspaceId) =>
  (s: PanesState): readonly WorkspacePane[] =>
    s.panesByWorkspace[workspaceId] ?? EMPTY_PANES

/** Active pane id for a workspace, or null if none. */
export const selectActivePaneId =
  (workspaceId: WorkspaceId) =>
  (s: PanesState): PaneId | null =>
    s.activePaneByWorkspace[workspaceId] ?? null

/** The active pane object for a workspace, or null if none resolved yet. */
export const selectActivePane =
  (workspaceId: WorkspaceId) =>
  (s: PanesState): WorkspacePane | null => {
    const panes = s.panesByWorkspace[workspaceId]
    const activeId = s.activePaneByWorkspace[workspaceId]
    if (!panes || !activeId) return null
    return panes.find((p) => p.paneId === activeId) ?? null
  }
