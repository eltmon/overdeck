// Open or navigate the wiki tab (PAN-6388, D4). One wiki tab per wiki per
// deck: addPane focuses the existing tab for the same (root, base path), and
// a requested page then moves that tab to it.

import type { WikiRef } from '@overdeck/contracts'
import { usePanesStore, type PaneId, type PaneSpec } from '../../lib/panesStore'

let nonceSeq = 0

/** The spec of the wiki tab for `wiki`, on `wikiPath` when given. */
export function wikiPaneSpec(wiki: WikiRef, wikiPath?: string): PaneSpec {
  return {
    paneType: 'wiki',
    label: wiki.label,
    wikiRootId: wiki.rootId,
    wikiBasePath: wiki.basePath,
    wikiKind: wiki.kind,
    wikiBundle: wiki.bundle === true,
    ...(wikiPath ? { wikiPath } : {}),
  }
}

/** Open (or focus) the wiki tab for `wiki` in `deckKey`, on `wikiPath` when given. Returns the pane id. */
export function openWikiPane(deckKey: string, wiki: WikiRef, wikiPath?: string): PaneId {
  const store = usePanesStore.getState()
  const paneId = store.addPane(deckKey, wikiPaneSpec(wiki, wikiPath))
  // addPane only focuses an existing tab for the same wiki, so a tab opened
  // before this flag existed (or whose bundle status changed) must be refreshed.
  store.updatePane(deckKey, paneId, { wikiBundle: wiki.bundle === true })
  // addPane focused an existing tab for the same wiki: move it to the requested page.
  if (wikiPath) store.updatePane(deckKey, paneId, { wikiPath, wikiFragment: undefined, wikiNonce: ++nonceSeq })
  return paneId
}

/** Show another page in a wiki tab. */
export function navigateWikiPane(deckKey: string, paneId: PaneId, wikiPath: string, fragment?: string): void {
  usePanesStore.getState().updatePane(deckKey, paneId, { wikiPath, wikiFragment: fragment, wikiNonce: ++nonceSeq })
}
