/**
 * The Stage's end of pane windows for one deck (PAN-6387): which tabs are
 * detached (derived from held Web Locks), opening and docking windows, and the
 * deck's open handlers for the inbox. State messages are the inbox's job.
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { isNativeBrowserHost } from '../../lib/desktopBrowserBridge'
import { usePanesStore, type WorkspacePane } from '../../lib/panesStore'
import { getPaneWindowLink } from './paneWindows/link'
import { paneWindowLock, parsePaneWindowLock } from './paneWindows/messages'
import { openPaneWindow, paneHasUnsavedText } from './paneWindows/openPaneWindow'
import { registerDeckOpenHandlers, type DeckOpenHandlers } from './paneWindows/PaneWindowInbox'
import { paneWindowTarget } from './paneWindows/poppable'

export interface PaneWindowHostHandlers extends DeckOpenHandlers {
  /** The numeric id of a conversation by name. */
  conversationId(name: string): number | undefined
}

export interface PaneWindowHost {
  detachedIds: ReadonlySet<string>
  canOpen(pane: WorkspacePane): boolean
  open(pane: WorkspacePane): void
  /** Ask the pane window to close; the lock release docks the tab. */
  dock(paneId: string): void
}

export function usePaneWindowHost(deckKey: string, handlers: PaneWindowHostHandlers): PaneWindowHost {
  const [detachedIds, setDetachedIds] = useState<ReadonlySet<string>>(() => new Set())

  // The newest handlers for forwarded opens; re-registered after every render.
  useEffect(() => registerDeckOpenHandlers(deckKey, handlers))

  useEffect(() => {
    const link = getPaneWindowLink()
    const cancels = new Map<string, () => void>() // its keys are the detached pane ids
    let disposed = false
    const markDetached = (paneId: string) => {
      if (!link.supportsPresence || cancels.has(paneId)) return
      setDetachedIds((ids) => new Set(ids).add(paneId))
      cancels.set(
        paneId,
        link.whenReleased(paneWindowLock(deckKey, paneId), () => {
          cancels.delete(paneId)
          if (disposed) return
          setDetachedIds((ids) => {
            const next = new Set(ids)
            next.delete(paneId)
            return next
          })
        }),
      )
    }
    // FR-10: pane windows that were already open when this Stage mounted.
    void link.held().then((names) => {
      if (disposed) return
      for (const name of names) {
        const parsed = parsePaneWindowLock(name)
        if (parsed?.deckKey === deckKey) markDetached(parsed.paneId)
      }
    })
    const unsubscribe = link.subscribe((message) => {
      if (message.kind !== 'hello' || message.deckKey !== deckKey) return
      // D7 during the handoff: text typed here while the window loaded would be
      // lost when the tab detaches, so send the window back instead.
      const pane = usePanesStore.getState().panesByWorkspace[deckKey]?.find((p) => p.paneId === message.paneId)
      if (pane && paneHasUnsavedText(pane)) {
        link.post({ kind: 'dock', deckKey, paneId: message.paneId })
        toast.error(`Save ${pane.label} before opening it in a new window.`)
        return
      }
      markDetached(message.paneId)
    })
    // D15: a detached tab that leaves the deck, by any close path, closes its window.
    const unsubscribeStore = usePanesStore.subscribe((state, prev) => {
      const before = prev.panesByWorkspace[deckKey]
      const after = state.panesByWorkspace[deckKey]
      if (!before || !after || before === after) return
      for (const paneId of cancels.keys()) {
        if (before.some((p) => p.paneId === paneId) && !after.some((p) => p.paneId === paneId)) {
          link.post({ kind: 'dock', deckKey, paneId })
        }
      }
    })
    return () => {
      disposed = true
      unsubscribe()
      unsubscribeStore()
      for (const cancel of cancels.values()) cancel()
    }
  }, [deckKey])

  const targetOf = (pane: WorkspacePane) =>
    paneWindowTarget(pane, { nativeBrowserHost: isNativeBrowserHost(), conversationId: handlers.conversationId })
  return {
    detachedIds,
    // A detached tab already has its window; opening it again would reload that window.
    canOpen: (pane) => !detachedIds.has(pane.paneId) && targetOf(pane) !== null,
    open: (pane) => {
      const target = detachedIds.has(pane.paneId) ? null : targetOf(pane)
      if (target) openPaneWindow(deckKey, pane, target)
    },
    dock: (paneId) => getPaneWindowLink().post({ kind: 'dock', deckKey, paneId }),
  }
}
