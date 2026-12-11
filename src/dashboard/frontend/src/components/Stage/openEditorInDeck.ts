import { usePanesStore } from '../../lib/panesStore'

/** Open (or focus) the editor tab for `filePath` in a deck (PAN-3260, PAN-4658 D4); the Stage and the pane-window inbox share it. */
export function openOrFocusEditorInDeck(deckKey: string, filePath: string, label: string, citeConversationName?: string | null): void {
  const store = usePanesStore.getState()
  const current = store.panesByWorkspace[deckKey] ?? []
  const existing = current.find((p) => p.paneType === 'editor' && p.editorFilePath === filePath)
  if (existing) {
    if (citeConversationName && existing.citeConversationName !== citeConversationName) {
      store.updatePane(deckKey, existing.paneId, { citeConversationName })
    }
    store.setActivePane(deckKey, existing.paneId)
  } else {
    store.addPane(deckKey, { paneType: 'editor', label, editorFilePath: filePath, ...(citeConversationName ? { citeConversationName } : {}) })
  }
}
