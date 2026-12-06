/**
 * Where a pane opened "beside" another goes in a deck's split layout (PAN-5287 `openBeside`;
 * shared with `openBrowserBeside` for PAN-6038). An unsplit deck splits into a row with the new
 * pane to the right of `beside`. A split deck puts the new pane in a region other than
 * `beside`'s, preferring a region that already shows a pane of the same kind, so the pane the
 * person is reading stays visible. A pane already on screen keeps its place.
 */
import { collectLeafIds, hasLeaf, leaf, leafCount, replaceLeaf, type PaneLayout } from '../../lib/paneLayout'

export interface BesideLayoutInput {
  readonly layout: PaneLayout | null
  /** The pane to stay beside (the caller's pane, or the active pane). */
  readonly beside: string | null
  /** The pane being opened. */
  readonly id: string
  /** Regions showing this kind of pane are reused first. */
  readonly prefer: (leafId: string) => boolean
  /** False when `beside` is only the active pane: an active pane of the preferred kind is then the region to reuse. */
  readonly besideExplicit: boolean
}

/** The layout after opening `id` beside `beside`, or null to keep the current one. */
export function layoutBeside({ layout, beside, id, prefer, besideExplicit }: BesideLayoutInput): PaneLayout | null {
  if (layout && leafCount(layout) > 1) {
    if (hasLeaf(layout, id)) return null
    const leaves = collectLeafIds(layout)
    const preferred =
      leaves.find((leafId) => leafId !== beside && prefer(leafId)) ?? (!besideExplicit && beside !== null && prefer(beside) ? beside : undefined)
    const target = preferred ?? leaves.find((leafId) => leafId !== beside) ?? leaves[0]
    return target ? replaceLeaf(layout, target, id) : null
  }
  if (beside && beside !== id) return { kind: 'split', dir: 'row', a: leaf(beside), b: leaf(id), ratio: 0.5 }
  return null
}
