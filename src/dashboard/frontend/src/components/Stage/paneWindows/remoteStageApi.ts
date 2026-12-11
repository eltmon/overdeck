/** A StageApi for a pane window: every call is carried out by the dashboard window (PAN-6404 D1). */
import type { StageApi } from '../types'
import type { PaneWindowMessage, StageApiCall } from './messages'

export function remoteStageApi(deckKey: string, paneId: string, post: (message: PaneWindowMessage) => void): StageApi {
  const call = (c: StageApiCall) => post({ kind: 'stage-api', deckKey, paneId, call: c })
  return {
    deckKey,
    openPane: (spec) => call({ method: 'openPane', spec }),
    openTypedPane: (paneType, opts) => call({ method: 'openTypedPane', paneType, terminalId: opts?.terminalId }),
    openIssue: (issueId, label) => call({ method: 'openIssue', issueId, label }),
    // The existing open-agent message has no paneId: the dashboard opens the agent tab in the deck.
    openOrFocusAgentPane: (conversationId, label) => post({ kind: 'open-agent', deckKey, conversationId, label }),
    toggleTerminal: () => call({ method: 'toggleTerminal' }),
    openTerminalDrawer: () => call({ method: 'openTerminalDrawer' }),
    openDock: (input) => call({ method: 'openDock', input }),
  }
}
