// @xterm/addon-web-links is MIT licensed, Copyright (c) 2017 The xterm.js authors.
/** Makes HTTP(S) URLs in terminal output open through the browser link router (PAN-6039, D-17). */
import type { BrowserTabOwner } from '@overdeck/contracts'
import { WebLinksAddon } from '@xterm/addon-web-links'
import type { Terminal } from '@xterm/xterm'

import { useActiveDock } from '../components/dock/activeDock'
import { layoutBeside } from '../components/Stage/stageBesideLayout'
import { useDeckLayoutStore } from './deckLayoutStore'
import { openBrowserPane, usePanesStore } from './panesStore'
import { routeBrowserLink, type BrowserLinkDeck } from './browserLinkRouting'

const ISSUE_SESSION = /^(?:agent|planning|work)-([a-z][a-z0-9]*-\d+)(?:-|$)/i

export function terminalBrowserOwner(sessionName: string): BrowserTabOwner {
  const issueId = ISSUE_SESSION.exec(sessionName)?.[1]
  return issueId ? { kind: 'issue', issueId: issueId.toUpperCase() } : { kind: 'floating' }
}

function activeDeck(): BrowserLinkDeck | null {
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

export function attachWebLinks(term: Pick<Terminal, 'loadAddon'>, sessionName: string): WebLinksAddon {
  const owner = terminalBrowserOwner(sessionName)
  const addon = new WebLinksAddon((event, url) => {
    void routeBrowserLink({
      url,
      owner,
      modifiers: { shift: event.shiftKey, mod: event.ctrlKey || event.metaKey },
      deck: activeDeck(),
    })
  })
  term.loadAddon(addon)
  return addon
}
