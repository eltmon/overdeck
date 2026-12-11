/**
 * Live code editors by draft key, so a root switch keeps the cursor, scroll
 * and focus (PAN-5290 C-D12).
 *
 * A root switch (`switchRoot`, `leaveEditWorkspace`) remounts every code pane
 * on the new root, because CodePaneSlot keys the pane by root and path. Before
 * the panes are retargeted, `carryViewStates` saves the view state and focus
 * of every live editor on the old root under the same path on the new root;
 * the remounted pane takes it with `takeViewState` and restores it.
 */
import { draftKey } from './code-drafts'
import type { CodeEditorInstance } from './MonacoCodeEditor'

type ViewEditor = Pick<CodeEditorInstance, 'saveViewState' | 'restoreViewState' | 'hasTextFocus' | 'focus'>

const live = new Map<string, ViewEditor[]>()
const carried = new Map<string, { viewState: unknown; focused: boolean }>()

/** Registers a mounted editor under its draft key; returns the unregister function. */
export function registerCodeEditor(key: string, editor: ViewEditor): () => void {
  live.set(key, [...(live.get(key) ?? []), editor])
  return () => {
    const rest = (live.get(key) ?? []).filter((e) => e !== editor)
    if (rest.length > 0) live.set(key, rest)
    else live.delete(key)
  }
}

/** Saves every live editor on fromRootId under the same path on toRootId. */
export function carryViewStates(fromRootId: string, toRootId: string): void {
  const prefix = draftKey(fromRootId, '')
  for (const [key, editors] of live) {
    if (!key.startsWith(prefix)) continue
    // Two panes on one file: the focused one wins, else the latest.
    const editor = editors.find((e) => e.hasTextFocus()) ?? editors[editors.length - 1]
    if (!editor) continue
    carried.set(draftKey(toRootId, key.slice(prefix.length)), { viewState: editor.saveViewState(), focused: editor.hasTextFocus() })
  }
}

/** Returns and forgets the carried state for key. */
export function takeViewState(key: string): { viewState: unknown; focused: boolean } | null {
  const state = carried.get(key) ?? null
  carried.delete(key)
  return state
}

const STASH_PREFIX = 'overdeck.pane-view-state:'

/**
 * Save the live editor's view state for a tab that is about to change windows
 * (PAN-6404 D11). The other window reads it with takeStashedViewState; storage
 * is shared by same-origin windows, the in-memory carry map is not.
 */
export function stashViewStateForPane(paneId: string, key: string): void {
  const editor = live.get(key)?.[0]
  if (!editor) return
  try {
    localStorage.setItem(
      STASH_PREFIX + paneId,
      JSON.stringify({ viewState: editor.saveViewState(), focused: editor.hasTextFocus(), savedAt: Date.now() }),
    )
  } catch {
    // Storage full or unavailable: the tab opens at the top, as before.
  }
}

/**
 * The stash id for a tab the dashboard adopts from a pane window: adoption gives
 * the tab a new pane id, so the state travels under the file's draft key instead.
 */
export const adoptedStashId = (key: string): string => `adopt:${key}`

/** How long an adoption stash waits for its tab's editor; an older one belongs to no tab. */
export const ADOPTED_STASH_MAX_AGE_MS = 60_000

/**
 * The stashed view state of a tab, removed on read. With `maxAgeMs`, a stash
 * saved longer ago than that is removed and ignored.
 */
export function takeStashedViewState(paneId: string, maxAgeMs?: number): { viewState: unknown; focused: boolean } | undefined {
  let raw: string | null
  try {
    raw = localStorage.getItem(STASH_PREFIX + paneId)
    if (raw === null) return undefined
    localStorage.removeItem(STASH_PREFIX + paneId)
  } catch {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || !('viewState' in parsed) || !('focused' in parsed)) return undefined
    const { viewState, focused, savedAt } = parsed as { viewState: unknown; focused: unknown; savedAt?: unknown }
    if (viewState === null || viewState === undefined || typeof focused !== 'boolean') return undefined
    if (maxAgeMs !== undefined && !(typeof savedAt === 'number' && Date.now() - savedAt <= maxAgeMs)) return undefined
    return { viewState, focused }
  } catch {
    return undefined
  }
}

/**
 * Adoption reuses a code tab the dashboard already shows (addPane focuses it), and
 * its mounted editor never reads the mount-time stash. Restore that editor now and
 * consume the stash; with no live editor, leave the stash for the tab that mounts.
 */
export function restoreAdoptedViewState(key: string): void {
  const editor = live.get(key)?.[0]
  if (!editor) return
  const state = takeStashedViewState(adoptedStashId(key), ADOPTED_STASH_MAX_AGE_MS)
  if (!state) return
  editor.restoreViewState(state.viewState as Parameters<ViewEditor['restoreViewState']>[0])
  if (state.focused) editor.focus()
}

export function resetViewStateRegistryForTests(): void {
  live.clear()
  carried.clear()
}
