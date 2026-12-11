/**
 * The deck-store side of the pane-window inbox (PAN-6387, PAN-6404): loading a
 * deck that is not in memory, putting a forwarded open on screen in a split
 * deck, and carrying out a pane window's StageApi call.
 */
import { useDeckLayoutStore } from '../../../lib/deckLayoutStore'
import { collectLeafIds, leafCount, replaceLeaf } from '../../../lib/paneLayout'
import { usePanesStore, type PaneId, type PaneSpec } from '../../../lib/panesStore'
import { useWorkDockStore } from '../../dock/workDockStore'
import { openIssueTabIn } from '../../frame/deck/useIssueSessionActions'
import { useTerminalStateStore } from '../../terminal/terminalStateStore'
import type { StageApi } from '../types'
import type { StageApiCall } from './messages'

/** Load the deck into memory when it is not, so an update is not dropped (FR-14). */
export function loaded(deckKey: string) {
  const store = usePanesStore.getState()
  if (!(deckKey in store.panesByWorkspace)) store.ensureHome(deckKey)
  return usePanesStore.getState()
}

/**
 * Put a pane a forwarded open just activated on screen in a split deck: it
 * replaces the leaf that was focused before the open, the rule showConversation
 * uses. An active pane outside the split would otherwise stay hidden behind it.
 */
export function placeInSplit(deckKey: string, focusedBefore: PaneId | null, paneId: PaneId | undefined): void {
  const layout = useDeckLayoutStore.getState().getLayout(deckKey)
  if (!paneId || !layout || leafCount(layout) < 2) return
  const leaves = collectLeafIds(layout)
  if (leaves.includes(paneId)) return
  const target = focusedBefore && leaves.includes(focusedBefore) ? focusedBefore : leaves[0]
  if (target) useDeckLayoutStore.getState().setLayout(deckKey, replaceLeaf(layout, target, paneId))
}

/** Carries out a pane window's StageApi call (PAN-6404 D1). */
export function applyStageApiCall(deckKey: string, senderPaneId: string, call: StageApiCall, api: StageApi | undefined): void {
  // The dock follows the active tab: activate the sender so it shows the sender's files, not another tab's.
  if (call.method === 'openDock') activateSender(deckKey, senderPaneId)
  runStageApiCall(deckKey, call, api)
  if (call.method === 'openPane' && call.spec.paneType === 'wiki') refreshWikiBundle(deckKey, call.spec)
}

/** Activate the pane-window tab's own tab in the deck (it shows the detached placeholder). */
function activateSender(deckKey: string, paneId: string): void {
  const store = loaded(deckKey)
  if (!store.panesByWorkspace[deckKey]?.some((p) => p.paneId === paneId)) return
  const before = store.activePaneByWorkspace[deckKey] ?? null
  store.setActivePane(deckKey, paneId)
  placeInSplit(deckKey, before, paneId)
}

/** addPane only focuses an existing wiki tab, so refresh its bundle flag as openWikiPane does. */
function refreshWikiBundle(deckKey: string, spec: PaneSpec): void {
  const store = usePanesStore.getState()
  const existing = store.panesByWorkspace[deckKey]?.find(
    (p) => p.paneType === 'wiki' && p.wikiRootId === spec.wikiRootId && p.wikiBasePath === spec.wikiBasePath,
  )
  const bundle = spec.wikiBundle === true
  if (existing && existing.wikiBundle !== bundle) store.updatePane(deckKey, existing.paneId, { wikiBundle: bundle })
}

function runStageApiCall(deckKey: string, call: StageApiCall, api: StageApi | undefined): void {
  if (api) {
    switch (call.method) {
      case 'openPane': return api.openPane(call.spec)
      case 'openTypedPane': return api.openTypedPane(call.paneType, { terminalId: call.terminalId })
      case 'openIssue': return api.openIssue(call.issueId, call.label)
      // A pane window cannot see the drawer, so it only ever opens it.
      case 'toggleTerminal':
      case 'openTerminalDrawer': return api.openTerminalDrawer()
      case 'openDock': return api.openDock?.(call.input)
    }
  }
  const store = loaded(deckKey)
  switch (call.method) {
    case 'openPane':
      store.addPane(deckKey, call.spec)
      return
    case 'openIssue':
      openIssueTabIn(deckKey, call.issueId, call.label)
      return
    case 'openTypedPane':
      store.addPane(deckKey, {
        paneType: call.paneType,
        label: call.paneType,
        ...(call.paneType === 'terminal' ? { terminalId: call.terminalId ?? null } : {}),
      })
      return
    case 'toggleTerminal':
    case 'openTerminalDrawer':
      useTerminalStateStore.getState().setTerminalOpen(deckKey, true)
      return
    case 'openDock':
      useWorkDockStore.getState().openDock(deckKey, call.input)
      return
  }
}
