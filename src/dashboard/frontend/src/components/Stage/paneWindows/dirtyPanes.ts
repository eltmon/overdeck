/** Panes whose unsaved text lives in component state (the editor pane), so the opener can refuse to detach them (PAN-6387 D7). */
const dirty = new Set<string>()
export function setPaneDirty(paneId: string, isDirty: boolean): void {
  if (isDirty) dirty.add(paneId)
  else dirty.delete(paneId)
}
export const isPaneDirty = (paneId: string): boolean => dirty.has(paneId)
