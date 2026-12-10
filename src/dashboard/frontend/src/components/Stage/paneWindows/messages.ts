/** The cross-window protocol of pane windows (PAN-6387). */
import type { PaneSpec, WorkspacePane } from '../../../lib/panesStore'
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
  // dashboard → pane window
  | ({ kind: 'dock' } & Addressed)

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
