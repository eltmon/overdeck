// @xterm/addon-web-links is MIT licensed, Copyright (c) 2017 The xterm.js authors.
/** Makes HTTP(S) URLs in terminal output open through the browser link router (PAN-6039, D-17). */
import type { BrowserTabOwner } from '@overdeck/contracts'
import { WebLinksAddon } from '@xterm/addon-web-links'
import type { Terminal } from '@xterm/xterm'

import { activeDeck } from './activeLinkDeck'
import { routeBrowserLink } from './browserLinkRouting'

const ISSUE_SESSION = /^(?:agent|planning|work)-([a-z][a-z0-9]*-\d+)(?:-|$)/i

export function terminalBrowserOwner(sessionName: string): BrowserTabOwner {
  const issueId = ISSUE_SESSION.exec(sessionName)?.[1]
  return issueId ? { kind: 'issue', issueId: issueId.toUpperCase() } : { kind: 'floating' }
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
