/**
 * In-place navigation of a code pane's Preview (PAN-6389): a Markdown link
 * retargets the tab that shows it, and Back/Forward walk the tab's history.
 */
import { useDocHistoryStore } from '../../../lib/docHistory'
import { usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import type { DocLinkTarget } from '../../chat/docLinkNavigation'
import { retargetCodePane } from '../openCodePane'
import { isMarkdownPath } from './CodePaneHeader'
import { draftKey, isDraftDirty, useCodeDrafts } from './code-drafts'

export interface PreviewPaneRef {
  deckKey: string
  paneId: string
  rootId: string
  path: string
}

const otherPaneShowing = (panes: readonly WorkspacePane[], self: PreviewPaneRef, path: string) =>
  panes.find(
    (p) =>
      p.paneId !== self.paneId && p.paneType === 'code' && p.explorerRootId === self.rootId && p.explorerPath === path &&
      p.explorerRef === undefined,
  )

/** D4: retarget `self` to `target`. False when a condition fails, so the caller falls back to the deck. */
export function navigatePreviewInPlace(self: PreviewPaneRef, target: DocLinkTarget): boolean {
  if (target.rootId !== self.rootId || target.line !== undefined || !isMarkdownPath(target.path)) return false
  const panes = usePanesStore.getState().panesByWorkspace[self.deckKey] ?? []
  if (!panes.some((p) => p.paneId === self.paneId)) return false
  if (isDraftDirty(useCodeDrafts.getState().drafts[draftKey(self.rootId, self.path)])) return false
  if (target.path !== self.path) {
    if (otherPaneShowing(panes, self, target.path)) return false
    useDocHistoryStore.getState().push(self.paneId, { path: self.path })
  }
  retargetCodePane(self.deckKey, self.paneId, { path: target.path, view: 'preview', fragment: target.fragment })
  return true
}

/** D5: one step of the tab's history; focuses another tab that already shows the entry. */
export function stepPreviewHistory(self: PreviewPaneRef, direction: 'back' | 'forward'): void {
  const entry = useDocHistoryStore.getState().step(self.paneId, direction, { path: self.path })
  if (!entry) return
  const panes = usePanesStore.getState().panesByWorkspace[self.deckKey] ?? []
  const other = otherPaneShowing(panes, self, entry.path)
  if (other) {
    usePanesStore.getState().setActivePane(self.deckKey, other.paneId)
    return
  }
  // D12: a tree single-click can retarget the italic pane to a non-Markdown file without touching
  // history, so a Forward entry may not be Markdown; it then opens with no view (its default).
  retargetCodePane(self.deckKey, self.paneId, { path: entry.path, view: isMarkdownPath(entry.path) ? 'preview' : undefined })
}
