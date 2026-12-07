/** The shown deck, as the browser link router needs it (PAN-6039 D-17; PAN-6050 desktop web links). */
import { useActiveDock } from '../components/dock/activeDock'
import { layoutBeside } from '../components/Stage/stageBesideLayout'
import type { BrowserLinkDeck } from './browserLinkRouting'
import { useDeckLayoutStore } from './deckLayoutStore'
import { openBrowserPane, usePanesStore } from './panesStore'

export function activeDeck(): BrowserLinkDeck | null {
  const dock = useActiveDock.getState().current
  if (!dock) return null
  const show = (id: string) => {
    const panes = usePanesStore.getState().panesByWorkspace[dock.deckKey] ?? []
    const panesById = new Map(panes.map((pane) => [pane.paneId, pane] as const))
    const layouts = useDeckLayoutStore.getState()
    const next = layoutBeside({
      layout: layouts.getLayout(dock.deckKey),
      beside: dock.activePaneId,
      id,
      prefer: (paneId) => panesById.get(paneId)?.paneType === 'browser',
      besideExplicit: false,
    })
    if (next) layouts.setLayout(dock.deckKey, next)
  }
  return {
    deckKey: dock.deckKey,
    openBrowserBeside: ({ owner, url }) => {
      const id = openBrowserPane(dock.deckKey, owner, url)
      show(id)
      return id
    },
    revealPane: show,
  }
}
