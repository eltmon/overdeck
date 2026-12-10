import type { PaneType, WorkspacePane } from '../../../lib/panesStore'

/** Pane types the generic pane window can render (PAN-6387 D6). 'wiki' added by PAN-6388. */
export const POPPABLE_PANE_TYPES: ReadonlySet<PaneType> = new Set<PaneType>(['code', 'editor', 'docs', 'plan', 'commits', 'browser', 'wiki'])
/** These read `pane.issueId ?? ctx.workspaceId`; in a pane window the fallback is the popout deck, so they need an issue id. */
const NEEDS_ISSUE: ReadonlySet<PaneType> = new Set<PaneType>(['docs', 'plan', 'commits'])

export interface PoppableEnv {
  /** isNativeBrowserHost(): a Browser tab may render in a webview only the dashboard window hosts. */
  nativeBrowserHost: boolean
  /** The numeric id of a conversation by name; undefined when unknown. */
  conversationId(name: string): number | undefined
}

export type PaneWindowTarget = { kind: 'pane' } | { kind: 'conversation'; id: number }

export function paneWindowTarget(pane: WorkspacePane, env: PoppableEnv): PaneWindowTarget | null {
  if (pane.paneType === 'agent') {
    const id = pane.conversationId ? env.conversationId(pane.conversationId) : undefined
    return id === undefined ? null : { kind: 'conversation', id }
  }
  if (!POPPABLE_PANE_TYPES.has(pane.paneType)) return null
  if (NEEDS_ISSUE.has(pane.paneType) && !pane.issueId) return null
  if (pane.paneType === 'browser' && env.nativeBrowserHost) return null
  return { kind: 'pane' }
}
