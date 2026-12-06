/**
 * Binds a browser pane to a server tab (PAN-6038, PRD D-11). On mount: the stored
 * `browserTabId` when that tab still exists; otherwise, for a conversation or issue owner, the
 * owner's most recently updated visible tab; otherwise a new tab (with `browserInitialUrl`).
 * The chosen id is written back to the pane, so the pane reattaches after a reload. A pane with
 * no owner (every pane persisted before P2) is floating.
 */
import type { BrowserTabOwner } from '@overdeck/contracts'
import { useEffect, useEffectEvent, useState } from 'react'

import { BrowserTabsApiError, getBrowserTab, listOwnerTabs, openBrowserTab } from '../../../../lib/browserTabsApi'
import { usePanesStore, type WorkspacePane } from '../../../../lib/panesStore'

const FLOATING: BrowserTabOwner = { kind: 'floating' }

/** Why the pane has no tab to show. */
export type BrowserTabBindingError =
  | { readonly kind: 'tab_limit'; readonly maxTabs: number }
  | {
      readonly kind: 'unavailable'
      readonly reason: string
      readonly message: string
      readonly fixCommand: string | null
      readonly libraries?: readonly string[]
    }
  | { readonly kind: 'failed'; readonly message: string }

export interface BrowserTabBinding {
  readonly tabId: string | null
  readonly error: BrowserTabBindingError | null
  /** Tries the binding again (after a tab limit, an engine fix or a network failure). */
  readonly retry: () => void
}

export const browserPaneOwner = (pane: WorkspacePane): BrowserTabOwner => pane.browserOwner ?? FLOATING

const bindingError = (error: unknown): BrowserTabBindingError => {
  if (error instanceof BrowserTabsApiError) {
    const body = error.body
    if (body.error === 'tab_limit_reached' && typeof body.maxTabs === 'number') return { kind: 'tab_limit', maxTabs: body.maxTabs }
    if (body.error === 'browser_unavailable') {
      return {
        kind: 'unavailable',
        reason: typeof body.reason === 'string' ? body.reason : 'launch_failed',
        message: error.message,
        fixCommand: typeof body.fixCommand === 'string' ? body.fixCommand : null,
        ...(Array.isArray(body.libraries) ? { libraries: body.libraries.filter((entry): entry is string => typeof entry === 'string') } : {}),
      }
    }
  }
  return { kind: 'failed', message: error instanceof Error ? error.message : String(error) }
}

/** Finds or opens the pane's tab: stored id, then the owner's newest tab, then a new one. */
async function resolveTab(pane: WorkspacePane): Promise<string> {
  if (pane.browserTabId && (await getBrowserTab(pane.browserTabId))) return pane.browserTabId
  const owner = browserPaneOwner(pane)
  const owned = await listOwnerTabs(owner)
  const newest = [...owned].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
  if (newest) return newest.tabId
  return (await openBrowserTab({ owner, ...(pane.browserInitialUrl ? { url: pane.browserInitialUrl } : {}) })).tabId
}

/**
 * One resolution per pane and attempt at a time. An effect that runs twice (React remounting a
 * component, or a re-render during the request) shares it instead of opening a second tab.
 */
const inflight = new Map<string, Promise<string>>()

function resolveTabOnce(key: string, pane: WorkspacePane): Promise<string> {
  const running = inflight.get(key)
  if (running) return running
  const resolving = resolveTab(pane)
  inflight.set(key, resolving)
  const forget = () => {
    if (inflight.get(key) === resolving) inflight.delete(key)
  }
  resolving.then(forget, forget)
  return resolving
}

export function useBrowserTab(pane: WorkspacePane, deckKey: string): BrowserTabBinding {
  const [tabId, setTabId] = useState<string | null>(null)
  const [error, setError] = useState<BrowserTabBindingError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const paneId = pane.paneId
  // Read once per attempt: the write-back below changes the pane but must not re-resolve.
  const currentPane = useEffectEvent(() => pane)

  useEffect(() => {
    let cancelled = false
    // The store holds the pane's latest record (a retry clears its tab id there first).
    const current = usePanesStore.getState().panesByWorkspace[deckKey]?.find((entry) => entry.paneId === paneId) ?? currentPane()
    resolveTabOnce(`${deckKey}\u0000${paneId}\u0000${attempt}`, current).then(
      (resolved) => {
        if (cancelled) return
        setTabId(resolved)
        if (current.browserTabId !== resolved) usePanesStore.getState().updatePane(deckKey, paneId, { browserTabId: resolved })
      },
      (failure: unknown) => {
        if (!cancelled) setError(bindingError(failure))
      },
    )
    return () => {
      cancelled = true
    }
  }, [deckKey, paneId, attempt])

  // PAN-6042 D-16: a reveal retargeted the pane to an agent's tab; show it without resolving again.
  // Once bound, the pane's stored id is the tab (the resolution writes its choice back there).
  const boundTabId = tabId !== null && pane.browserTabId ? pane.browserTabId : tabId

  return {
    tabId: boundTabId,
    error,
    retry: () => {
      // Drop the old tab at once, so nothing streams a tab that is gone while the new one resolves.
      setTabId(null)
      setError(null)
      setAttempt((value) => value + 1)
    },
  }
}
