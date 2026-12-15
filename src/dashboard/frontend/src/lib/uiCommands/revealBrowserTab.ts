// Act on a reveal-browser-tab UI command (PAN-6042 D-16, §5.10): show the tab an agent opened in
// its owner's browser pane. Retargets that pane, or opens one beside the conversation's agent
// pane. It never focuses or raises the window, and it switches decks never: in another deck it
// adds the pane and toasts "<label> opened a browser tab" with a Show action.

import { withDeckHistoryMode } from '../deckHistory'
import { revealDeckPane } from '../revealDeckPane'
import { toast } from 'sonner'
import type { UiRevealBrowserTabCommand } from '@overdeck/contracts'

import { layoutBeside } from '../../components/Stage/stageBesideLayout'
import { useActiveDock } from '../../components/dock/activeDock'
import type { DeckNavigation } from '../../components/frame/deck/deckNavigation'
import { useDeckLayoutStore } from '../deckLayoutStore'
import { openBrowserPane, sameOwnedBrowser, selectActivePaneId, usePanesStore } from '../panesStore'

/** The deck on screen now (the Stage registers its dock), or null off the deck. */
export const activeDeckKey = (): string | null => useActiveDock.getState().current?.deckKey ?? null

export function revealBrowserTab(
  command: Pick<UiRevealBrowserTabCommand, 'tabId' | 'owner' | 'deckKey' | 'label'>,
  navigation: Pick<DeckNavigation, 'openInDeck'>,
  active: string | null = activeDeckKey(),
): string | null {
  return withDeckHistoryMode('replace', () => {
  const deckKey = command.deckKey ?? active
  if (!deckKey) return null
  const onScreen = deckKey === active
  const panes = usePanesStore.getState()
  panes.ensureHome(deckKey)
  const before = selectActivePaneId(deckKey)(usePanesStore.getState())
  const deckPanes = usePanesStore.getState().panesByWorkspace[deckKey] ?? []
  const existing = deckPanes.find((pane) => pane.paneType === 'browser' && sameOwnedBrowser(pane.browserOwner, command.owner))
  let paneId: string
  if (existing) {
    paneId = existing.paneId
    panes.updatePane(deckKey, paneId, { browserTabId: command.tabId })
  } else {
    paneId = openBrowserPane(deckKey, command.owner)
    panes.updatePane(deckKey, paneId, { browserTabId: command.tabId })
    const owner = command.owner
    const beside =
      owner.kind === 'conversation'
        ? (deckPanes.find((pane) => pane.paneType === 'agent' && pane.conversationId === owner.name)?.paneId ?? null)
        : before
    const layouts = useDeckLayoutStore.getState()
    const next = layoutBeside({
      layout: layouts.getLayout(deckKey),
      beside,
      id: paneId,
      prefer: (leafId) => deckPanes.find((pane) => pane.paneId === leafId)?.paneType === 'browser',
      besideExplicit: beside !== null && beside !== before,
    })
    if (next) layouts.setLayout(deckKey, next)
  }
  if (onScreen) {
    panes.setActivePane(deckKey, paneId)
  } else {
    // Another deck: keep its active pane, and offer to go there.
    if (before && before !== paneId) panes.setActivePane(deckKey, before)
    toast(`${command.label} opened a browser tab`, {
      action: { label: 'Show', onClick: () => {
        revealDeckPane(deckKey, paneId)
        navigation.openInDeck({ projectKey: deckKey })
      } },
    })
  }
  return paneId
  })
}
