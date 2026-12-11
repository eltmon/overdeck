import type { PaneType, WorkspacePane } from '../../../lib/panesStore'

/** Pane types the generic pane window can render (PAN-6387 D6). 'wiki' added by PAN-6388; 'home' and 'issue' by PAN-6404. */
export const POPPABLE_PANE_TYPES: ReadonlySet<PaneType> = new Set<PaneType>(['code', 'editor', 'docs', 'plan', 'commits', 'browser', 'wiki', 'home', 'issue'])
/** These read `pane.issueId ?? ctx.workspaceId`; in a pane window the fallback is the popout deck, so they need an issue id. */
const NEEDS_ISSUE: ReadonlySet<PaneType> = new Set<PaneType>(['docs', 'plan', 'commits', 'issue'])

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
    if (id !== undefined) return { kind: 'conversation', id }
    // PAN-6404: a pipeline agent tab (a session, no conversation) opens as a pane window.
    return pane.agentId && !pane.conversationId ? { kind: 'pane' } : null
  }
  if (!POPPABLE_PANE_TYPES.has(pane.paneType)) return null
  if (NEEDS_ISSUE.has(pane.paneType) && !pane.issueId) return null
  if (pane.paneType === 'browser' && env.nativeBrowserHost) return null
  return { kind: 'pane' }
}

/** Tabs whose pane-window body needs the deck's data: the session tree, conversations and costs (PAN-6404 D2). */
export function needsDeckData(pane: WorkspacePane): boolean {
  return pane.paneType === 'home' || pane.paneType === 'issue' || (pane.paneType === 'agent' && !!pane.agentId && !pane.conversationId)
}
