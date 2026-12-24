/** Opens a tab in its own OS window (PAN-6387). Returns false when nothing opened. */
import { toast } from 'sonner'
import { flushPanesPersistence, usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import { draftKey, isDraftDirty, useCodeDrafts } from '../../explorer/code/code-drafts'
import { readPreviewScrollRatio } from '../../explorer/code/preview-scroll'
import { adoptedStashId, stashViewStateForPane, takeStashedViewState } from '../../explorer/code/view-state-registry'
import type { PlanPlace } from '../../xbrief/document/DocumentViewer.jsx'
import { hasPlanDraft, usePlanDrafts } from '../../xbrief/planDrafts'
import { encodePlace, PLAN_WINDOW_FEATURES, WINDOW_BLOCKED_MESSAGE } from '../../xbrief/planWindow'
import { isPaneDirty } from './dirtyPanes'
import { paneWindowName } from './messages'
import type { PaneWindowTarget } from './poppable'

export const CONVERSATION_WINDOW_FEATURES = 'popup=yes,width=920,height=1040'
export const PANE_WINDOW_FEATURES = 'popup=yes,width=1000,height=900'

/** A code pane's draft key, which is also its live editor's key; null for any other pane, and for a read-only commit tab (PAN-6706). */
export function codePaneDraftKey(pane: WorkspacePane): string | null {
  return pane.paneType === 'code' && pane.explorerRootId && pane.explorerPath && !pane.explorerRef
    ? draftKey(pane.explorerRootId, pane.explorerPath)
    : null
}

/**
 * Save a code pane's cursor and scroll for the window it moves to (PAN-6404 D11).
 * `forAdoption`: the dashboard adopts the tab under a new pane id, so it is saved under the file's key.
 */
export function stashCodePaneViewState(pane: WorkspacePane, forAdoption = false): void {
  const key = codePaneDraftKey(pane)
  if (key) stashViewStateForPane(forAdoption ? adoptedStashId(key) : pane.paneId, key)
}

/** The pane's text differs from disk in this window (D7, D19). */
export function paneHasUnsavedText(pane: WorkspacePane): boolean {
  const key = codePaneDraftKey(pane)
  if (key) return isDraftDirty(useCodeDrafts.getState().drafts[key]) || hasPlanDraft(key)
  return pane.paneType === 'editor' && isPaneDirty(pane.paneId)
}

/** What to do about a pane's unsaved text before `action`. An edited copy of another file can only be exported or reset. */
export function unsavedPaneMessage(pane: WorkspacePane, action: string): string {
  const key = codePaneDraftKey(pane)
  const copy = key && !isDraftDirty(useCodeDrafts.getState().drafts[key]) ? usePlanDrafts.getState().drafts[key]?.copy : undefined
  if (!copy) return `Save ${pane.label} before ${action}.`
  return `${pane.label} holds edits to the copy ${copy.name}. Export the copy to keep them, then choose Review edits and Reset draft before ${action}.`
}

export function paneWindowUrl(deckKey: string, paneId: string, previewScroll?: number, place?: PlanPlace): string {
  const params = new URLSearchParams({ deck: deckKey, pane: paneId })
  if (previewScroll !== undefined) params.set('scroll', previewScroll.toFixed(4))
  if (place) params.set('place', encodePlace(place))
  return `/popout/pane?${params.toString()}`
}

/** `place`: where the plan viewer in this tab is, so the window opens there (PAN-7200). */
export function openPaneWindow(deckKey: string, pane: WorkspacePane, target: PaneWindowTarget, place?: PlanPlace): boolean {
  if (target.kind === 'conversation') {
    return window.open(`/popout/conversation/${target.id}`, '_blank', CONVERSATION_WINDOW_FEATURES) !== null
  }
  if (paneHasUnsavedText(pane)) {
    toast.error(unsavedPaneMessage(pane, 'opening it in a new window'))
    return false
  }
  // D13: a detached tab must not be the reusable preview tab a tree click retargets.
  if (pane.explorerPreview) usePanesStore.getState().updatePane(deckKey, pane.paneId, { explorerPreview: false })
  // The pane window reads the stored deck, so the latest spec must be on disk first.
  flushPanesPersistence()
  const scroll = readPreviewScrollRatio(document.querySelector(`[data-pane-id="${CSS.escape(pane.paneId)}"]`))
  stashCodePaneViewState(pane)
  const opened = window.open(
    paneWindowUrl(deckKey, pane.paneId, scroll, place),
    paneWindowName(pane.paneId),
    place ? PLAN_WINDOW_FEATURES : PANE_WINDOW_FEATURES,
  )
  if (opened === null) {
    // No window will read it; a later editor of this tab must not restore it.
    takeStashedViewState(pane.paneId)
    toast.error(WINDOW_BLOCKED_MESSAGE)
    return false
  }
  return true
}
