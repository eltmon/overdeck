/** The unsaved-changes dot on a code pane's tab (PAN-5187, FR-7). */
import { usePlanDrafts } from '../../xbrief/planDrafts'
import { draftKey, selectIsDirty, useCodeDrafts } from './code-drafts'

export function CodeTabDirtyDot({ rootId, path }: { rootId?: string; path?: string }) {
  const dirty = useCodeDrafts(selectIsDirty(rootId, path))
  const planDirty = usePlanDrafts((s) => rootId !== undefined && path !== undefined && draftKey(rootId, path) in s.drafts)
  if (!dirty && !planDirty) return null
  return (
    <span aria-label="Unsaved changes" className="text-muted-foreground">
      ●
    </span>
  )
}
