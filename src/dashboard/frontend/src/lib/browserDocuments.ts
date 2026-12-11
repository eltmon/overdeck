/**
 * Opens a local document in a browser tab (PAN-6052, browser epic PAN-6035 pillar P16, PRD WI-B5,
 * T3-5): the explorer's "Open in browser". The tab opens with `POST /api/browser/tabs` and
 * `{ owner, document: { root, path } }`, and shows in the owner's browser pane, as
 * `routeBrowserLink` shows a link's tab; a refusal toasts the route's message.
 */
import { BROWSER_DOCUMENT_EXTENSIONS, type BrowserDocumentRef, type BrowserTabOwner } from '@overdeck/contracts'
import { toast } from 'sonner'

import { ownerPane, type BrowserLinkDeck } from './browserLinkRouting'
import { openBrowserTab } from './browserTabsApi'
import { usePanesStore } from './panesStore'

/** Whether a tab opens `path` as a document (.html, .htm, .pdf, .svg). */
export function isBrowserDocumentPath(path: string): boolean {
  const lower = path.toLowerCase()
  return BROWSER_DOCUMENT_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

/** The tab owner of an explorer root: its issue, else a floating tab. */
export function browserOwnerOfRoot(rootId: string): BrowserTabOwner {
  const issue = /^issue:(.+)$/.exec(rootId)
  return issue ? { kind: 'issue', issueId: issue[1]! } : { kind: 'floating' }
}

export async function openBrowserDocument(input: {
  readonly owner: BrowserTabOwner
  readonly document: BrowserDocumentRef
  readonly deck: BrowserLinkDeck | null
}): Promise<void> {
  let tabId: string
  try {
    tabId = (await openBrowserTab({ owner: input.owner, document: input.document })).tabId
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
    return
  }
  const deck = input.deck
  if (!deck) return
  let pane = ownerPane(deck.deckKey, input.owner)
  if (!pane) {
    const paneId = deck.openBrowserBeside({ owner: input.owner })
    pane = (usePanesStore.getState().panesByWorkspace[deck.deckKey] ?? []).find((candidate) => candidate.paneId === paneId)
  }
  if (!pane) return
  usePanesStore.getState().updatePane(deck.deckKey, pane.paneId, { browserTabId: tabId })
  deck.revealPane?.(pane.paneId)
  usePanesStore.getState().setActivePane(deck.deckKey, pane.paneId)
}
