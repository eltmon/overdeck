// Open a file from the explorer as a Stage 'code' pane (PAN-5186, FR-22).
//
// The code pane spec carries the explorer root and the root-relative path.
// A content-search hit also carries a reveal target: line, column and a fresh
// nonce, the same pattern agent panes use for targetMessageId/targetMessageNonce.
// The code pane renderer is PAN-5187's; this module only writes the spec.
//
// Preview panes (PAN-5187, D-C14): a `preview` open reuses the root's one
// preview pane (italic tab) instead of adding a tab per file. Opening the
// same file without `preview` makes that pane permanent.
//
// A ref target (PAN-6706) opens a read-only tab on that file as it was at a
// full commit id, keyed separately from the (root, path) working-copy tab.
// It is never a preview pane and carries no explorerView (always Monaco,
// never the Preview toggle).

import { shortCommitId } from '@overdeck/contracts'
import { usePanesStore, type PaneId, type WorkspacePane } from '../../lib/panesStore'

export interface CodePaneTarget {
  rootId: string
  path: string
  line?: number
  column?: number
  /** Open in the root's reusable preview pane (a single click in the tree). Ignored when `ref` is set. */
  preview?: boolean
  /** The view to open in; absent keeps the pane's default (PAN-6389). Ignored when `ref` is set. */
  view?: 'edit' | 'preview'
  /** A heading slug the Preview scrolls to (PAN-6389). Ignored when `line` is set. */
  fragment?: string
  /** Open a read-only tab on this full commit id's version of the file instead of the working copy (PAN-6706). */
  ref?: string
}

// Module counter: each reveal gets a strictly larger nonce, so the code pane
// re-runs its reveal even when the same line is opened twice.
let revealSeq = 0

/** The reveal fields for a target: a line wins over a fragment; neither means no change. */
function revealPatch(target: { line?: number; column?: number; fragment?: string }): Partial<WorkspacePane> {
  if (target.line !== undefined) {
    return {
      explorerRevealLine: target.line,
      explorerRevealColumn: target.column ?? 1,
      explorerRevealSlug: undefined,
      explorerRevealNonce: ++revealSeq,
    }
  }
  if (target.fragment) {
    return {
      explorerRevealSlug: target.fragment,
      explorerRevealLine: undefined,
      explorerRevealColumn: undefined,
      explorerRevealNonce: ++revealSeq,
    }
  }
  return {}
}

/** The tab label for a code pane: the basename of the path ('' → the path). */
export function codePaneLabel(path: string): string {
  const base = path.split('/').filter(Boolean).pop()
  return base || path
}

/**
 * Open `target` in deck `deckKey`, in this order:
 * - a code pane for the same (root, path) is focused and gets the reveal
 *   patch; a non-preview open also makes a preview pane permanent;
 * - a preview open retargets the root's preview pane, if it has one;
 * - otherwise a new pane is added (a preview pane for a preview open).
 * Returns the pane id.
 */
export function openCodePane(deckKey: string, target: CodePaneTarget): PaneId {
  const store = usePanesStore.getState()
  // A ref target is never a preview and never carries a view (D3 note below
  // does not apply: a commit tab has no Preview toggle).
  const preview = target.preview === true && target.ref === undefined
  const patch = revealPatch(target)
  // D3: a line reveal needs Monaco, so a line with no explicit view forces Edit,
  // even onto a pane whose stored view is Preview (FR-5/FR-8).
  const view = target.ref !== undefined ? undefined : target.view ?? (target.line !== undefined ? 'edit' : undefined)
  const panes = store.panesByWorkspace[deckKey] ?? []
  const existing = panes.find(
    (p) =>
      p.paneType === 'code' && p.explorerRootId === target.rootId && p.explorerPath === target.path &&
      (p.explorerRef ?? undefined) === target.ref,
  )
  if (existing) {
    const pin: Partial<WorkspacePane> = {
      ...(!preview && existing.explorerPreview ? { explorerPreview: false } : {}),
      ...(view ? { explorerView: view } : {}),
    }
    if (Object.keys(patch).length > 0 || Object.keys(pin).length > 0) {
      store.updatePane(deckKey, existing.paneId, { ...patch, ...pin })
    }
    store.setActivePane(deckKey, existing.paneId)
    return existing.paneId
  }
  if (preview) {
    const previewPane = panes.find(
      (p) => p.paneType === 'code' && p.explorerRootId === target.rootId && p.explorerPreview === true && p.explorerRef === undefined,
    )
    if (previewPane) {
      store.updatePane(deckKey, previewPane.paneId, {
        explorerPath: target.path,
        label: codePaneLabel(target.path),
        explorerView: view,
        explorerRevealLine: undefined,
        explorerRevealColumn: undefined,
        explorerRevealSlug: undefined,
        ...patch,
      })
      store.setActivePane(deckKey, previewPane.paneId)
      return previewPane.paneId
    }
  }
  return store.addPane(deckKey, {
    paneType: 'code',
    label: target.ref !== undefined ? `${codePaneLabel(target.path)} @ ${shortCommitId(target.ref)}` : codePaneLabel(target.path),
    explorerRootId: target.rootId,
    explorerPath: target.path,
    explorerPreview: preview,
    explorerView: view,
    ...(target.ref !== undefined ? { explorerRef: target.ref } : {}),
    ...patch,
  })
}

/**
 * Point an existing code pane at another file of its root (PAN-6389 in-place navigation).
 * Clears any stale line reveal; a fragment sets the heading reveal.
 */
export function retargetCodePane(
  deckKey: string,
  paneId: PaneId,
  target: { path: string; view?: 'edit' | 'preview'; fragment?: string },
): void {
  usePanesStore.getState().updatePane(deckKey, paneId, {
    explorerPath: target.path,
    label: codePaneLabel(target.path),
    explorerView: target.view,
    explorerRevealLine: undefined,
    explorerRevealColumn: undefined,
    explorerRevealSlug: undefined,
    ...revealPatch({ fragment: target.fragment }),
  })
}
