/** The cross-window protocol of pane windows (PAN-6387). */
import type { PaneSpec, PaneType, WorkspacePane } from '../../../lib/panesStore'
import type { Issue } from '../../../types'
import type { ViewMode } from '../../chat/useNeedsTerminalAutoSwitch'
import type { OpenDockInput } from '../../dock/workDockStore'
import type { OpenBesideInput } from '../StageDeckContext'

export const PANE_WINDOW_CHANNEL = 'overdeck.pane-windows'
const LOCK_PREFIX = 'overdeck.pane-window:'

export const popoutDeckKey = (paneId: string): string => `popout:${paneId}`
export const paneWindowName = (paneId: string): string => `overdeck-pane-${paneId}`
export const paneWindowLock = (deckKey: string, paneId: string): string => `${LOCK_PREFIX}${deckKey}:${paneId}`

/** Inverse of paneWindowLock. A pane id has no ':'; a deck key may. */
export function parsePaneWindowLock(name: string): { deckKey: string; paneId: string } | null {
  if (!name.startsWith(LOCK_PREFIX)) return null
  const rest = name.slice(LOCK_PREFIX.length)
  const at = rest.lastIndexOf(':')
  if (at <= 0 || at === rest.length - 1) return null
  return { deckKey: rest.slice(0, at), paneId: rest.slice(at + 1) }
}

interface Addressed { deckKey: string; paneId: string }

/** A StageApi call a pane window asks the dashboard window to carry out (PAN-6404). */
export type StageApiCall =
  | { method: 'openPane'; spec: PaneSpec }
  | { method: 'openTypedPane'; paneType: PaneType; terminalId?: string | null }
  | { method: 'openIssue'; issueId: string; label: string }
  | { method: 'toggleTerminal' }
  | { method: 'openTerminalDrawer' }
  | { method: 'openDock'; input: OpenDockInput }

export type PaneWindowMessage =
  // pane window → dashboard
  | ({ kind: 'hello' } & Addressed)
  | ({ kind: 'spec'; spec: PaneSpec } & Addressed)
  | ({ kind: 'closed' } & Addressed)
  | ({ kind: 'bye'; previewScroll?: number } & Addressed)
  | { kind: 'adopt'; deckKey: string; spec: PaneSpec }
  | { kind: 'open-beside'; deckKey: string; input: OpenBesideInput }
  | { kind: 'open-agent'; deckKey: string; conversationId: string; label: string }
  | { kind: 'open-editor'; deckKey: string; filePath: string; label: string; citeConversationName?: string | null }
  | ({ kind: 'stage-api'; call: StageApiCall } & Addressed)
  // viewMode is what useCreateConversation.create accepts, so the dashboard can open the tab in it.
  | ({ kind: 'created-conversation'; name: string; routeKey: string; label: string; viewMode?: ViewMode } & Addressed)
  | ({ kind: 'select-feature'; issueId: string } & Addressed)
  // The dashboard owns the issue drawer; a pane window has none.
  | ({ kind: 'issue-drawer'; issueId: string } & Addressed)
  | ({ kind: 'open-path'; path: string } & Addressed)
  | ({ kind: 'plan-dialog'; issue: Issue } & Addressed)
  | ({ kind: 'xbrief'; issueId: string } & Addressed)
  | ({ kind: 'needs-you'; key: string } & Addressed)
  // Return to dashboard from a window restored from its URL: adopt the tab and confirm with `adopted`.
  | ({ kind: 'return-adopt'; spec: PaneSpec } & Addressed)
  // dashboard → pane window
  | ({ kind: 'dock' } & Addressed)
  | ({ kind: 'adopted' } & Addressed)

/** A pane's fields without its identity: what the pane window sends and adopts. */
export function paneSpecOf(pane: WorkspacePane): PaneSpec {
  const { paneId: _id, createdAt: _at, ...spec } = pane
  return spec
}

/** The patch that makes `current` equal `next`: next's fields, plus undefined for fields only current has. */
export function specPatch(current: WorkspacePane, next: PaneSpec): Partial<WorkspacePane> {
  const cleared: Record<string, undefined> = {}
  for (const key of Object.keys(current)) {
    if (key !== 'paneId' && key !== 'createdAt' && !(key in next)) cleared[key] = undefined
  }
  return { ...cleared, ...next }
}
