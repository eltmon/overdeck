/**
 * Carries a Markdown Preview's scroll position between windows (PAN-6387 D10).
 * A ratio (0..1) survives a different window height; pixels would not.
 */
const PREVIEW_SELECTOR = '[data-testid="code-pane-markdown"]'
const pending = new Map<string, number>()

export function setPendingPreviewScroll(paneId: string, ratio: number): void {
  if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) pending.set(paneId, ratio)
}

/** The ratio waiting for this pane, removed so it applies once. */
export function takePendingPreviewScroll(paneId: string): number | undefined {
  const ratio = pending.get(paneId)
  pending.delete(paneId)
  return ratio
}

/** The scroll ratio of the Preview inside `root`; undefined when there is none or it cannot scroll. */
export function readPreviewScrollRatio(root: ParentNode | null): number | undefined {
  const el = root?.querySelector<HTMLElement>(PREVIEW_SELECTOR)
  if (!el) return undefined
  const range = el.scrollHeight - el.clientHeight
  return range > 0 ? el.scrollTop / range : undefined
}

export function applyPreviewScrollRatio(el: HTMLElement, ratio: number): void {
  el.scrollTop = ratio * (el.scrollHeight - el.clientHeight)
}
