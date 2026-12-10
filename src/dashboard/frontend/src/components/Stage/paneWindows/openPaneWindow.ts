/** Opens a tab in its own OS window (PAN-6387). Returns false when nothing opened. */
import { toast } from 'sonner'
import { flushPanesPersistence, usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import { draftKey, isDraftDirty, useCodeDrafts } from '../../explorer/code/code-drafts'
import { readPreviewScrollRatio } from '../../explorer/code/preview-scroll'
import { isPaneDirty } from './dirtyPanes'
import { paneWindowName } from './messages'
import type { PaneWindowTarget } from './poppable'

export const CONVERSATION_WINDOW_FEATURES = 'popup=yes,width=920,height=1040'
export const PANE_WINDOW_FEATURES = 'popup=yes,width=1000,height=900'

/** The pane's text differs from disk in this window (D7, D19). */
export function paneHasUnsavedText(pane: WorkspacePane): boolean {
  if (pane.paneType === 'code' && pane.explorerRootId && pane.explorerPath) {
    return isDraftDirty(useCodeDrafts.getState().drafts[draftKey(pane.explorerRootId, pane.explorerPath)])
  }
  return pane.paneType === 'editor' && isPaneDirty(pane.paneId)
}

export function paneWindowUrl(deckKey: string, paneId: string, previewScroll?: number): string {
  const params = new URLSearchParams({ deck: deckKey, pane: paneId })
  if (previewScroll !== undefined) params.set('scroll', previewScroll.toFixed(4))
  return `/popout/pane?${params.toString()}`
}

export function openPaneWindow(deckKey: string, pane: WorkspacePane, target: PaneWindowTarget): boolean {
  if (target.kind === 'conversation') {
    return window.open(`/popout/conversation/${target.id}`, '_blank', CONVERSATION_WINDOW_FEATURES) !== null
  }
  if (paneHasUnsavedText(pane)) {
    toast.error(`Save ${pane.label} before opening it in a new window.`)
    return false
  }
  // D13: a detached tab must not be the reusable preview tab a tree click retargets.
  if (pane.explorerPreview) usePanesStore.getState().updatePane(deckKey, pane.paneId, { explorerPreview: false })
  // The pane window reads the stored deck, so the latest spec must be on disk first.
  flushPanesPersistence()
  const scroll = readPreviewScrollRatio(document.querySelector(`[data-pane-id="${CSS.escape(pane.paneId)}"]`))
  const opened = window.open(paneWindowUrl(deckKey, pane.paneId, scroll), paneWindowName(pane.paneId), PANE_WINDOW_FEATURES)
  if (opened === null) {
    toast.error('The browser blocked the new window. Allow pop-ups for this site, then try again.')
    return false
  }
  return true
}
