/** Browser rows for the app command palette (PAN-6039, FR-19). */
import { useMemo, type ElementType } from 'react'
import { Globe, Server } from 'lucide-react'
import type { BrowserTabOwner } from '@overdeck/contracts'

import { useBrowserDevServers } from '../lib/browserDevServers'
import { useCommandDeckSelection } from '../lib/commandDeckSelection'
import { useDeckLayoutStore } from '../lib/deckLayoutStore'
import { openBrowserPane, usePanesStore } from '../lib/panesStore'
import { useActiveDock, type ActiveDock } from './dock/activeDock'
import { layoutBeside } from './Stage/stageBesideLayout'

export interface BrowserPaletteAction {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly icon: ElementType
  readonly group: 'Navigation'
  readonly keywords: string[]
  readonly onSelect: () => void
}

function openInActiveDeck(dock: ActiveDock | null, owner: BrowserTabOwner, url?: string): void {
  if (!dock) return
  const panesStore = usePanesStore.getState()
  const panes = panesStore.panesByWorkspace[dock.deckKey] ?? []
  const panesById = new Map(panes.map((pane) => [pane.paneId, pane] as const))
  const layoutStore = useDeckLayoutStore.getState()
  const id = openBrowserPane(dock.deckKey, owner, url)
  const next = layoutBeside({
    layout: layoutStore.getLayout(dock.deckKey),
    beside: dock.activePaneId,
    id,
    prefer: (paneId) => panesById.get(paneId)?.paneType === 'browser',
    besideExplicit: false,
  })
  if (next) layoutStore.setLayout(dock.deckKey, next)
  panesStore.setActivePane(dock.deckKey, id)
}

export function useBrowserPaletteActions(onNavigate: (tab: string) => void): BrowserPaletteAction[] {
  const dock = useActiveDock((state) => state.current)
  const selectedConversation = useCommandDeckSelection((state) => state.selectedConversation)
  const selectedFeature = useCommandDeckSelection((state) => state.selectedFeature)
  const selectedOwner: BrowserTabOwner = selectedConversation
    ? { kind: 'conversation', name: selectedConversation }
    : selectedFeature
      ? { kind: 'issue', issueId: selectedFeature }
      : { kind: 'floating' }
  const { servers } = useBrowserDevServers(selectedOwner)

  return useMemo(() => {
    const open = (owner: BrowserTabOwner, url?: string) => {
      onNavigate('command-deck')
      openInActiveDeck(dock, owner, url)
    }
    const browserOwner: BrowserTabOwner = selectedConversation ? { kind: 'conversation', name: selectedConversation } : { kind: 'floating' }
    return [
      {
        id: 'open-browser',
        label: 'Open browser',
        description: selectedConversation ? 'Open beside the active conversation' : 'Open in the active deck',
        icon: Globe,
        group: 'Navigation' as const,
        keywords: ['browser', 'web', 'open'],
        onSelect: () => open(browserOwner),
      },
      ...servers.map((server) => ({
        id: `open-browser-server-${selectedOwner.kind}-${server.url}`,
        label: `Open ${server.label} (${server.port === null ? new URL(server.url).host : `:${server.port}`})`,
        description: server.url,
        icon: Server,
        group: 'Navigation' as const,
        keywords: ['browser', 'dev server', server.label, server.url],
        onSelect: () => open(selectedOwner, server.url),
      })),
    ]
  }, [dock, onNavigate, selectedConversation, selectedOwner, servers])
}
