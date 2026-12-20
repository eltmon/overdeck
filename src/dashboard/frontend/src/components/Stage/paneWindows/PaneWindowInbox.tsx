/**
 * The dashboard window's receiver for pane-window messages (PAN-6387 D5, D9, D16).
 * Mounted once in App's dashboard branch, so a pane window's changes reach the
 * panes store even while its project's Stage is not on screen. Never mounted in
 * a pane window: it would load dashboard decks into that window's store and
 * persist them (NFR-2).
 */
import { useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect } from 'react'
import { useCommandDeckSelection } from '../../../lib/commandDeckSelection'
import { ALL_PROJECTS_KEY } from '../../../lib/deckKeys'
import { usePanesStore } from '../../../lib/panesStore'
import { pendingInputItemKey, useNeedsYouItems, type NeedsYouItem } from '../../../lib/selectors/needsYou'
import { openPendingInputSubject } from '../../../lib/navigateToDecision'
import type { PendingInputSubject } from '../../../lib/store'
import { usePendingInputSubjects } from '../../../lib/useDecisions'
import { useDashboardStore } from '../../../lib/store'
import { openConversationTab } from '../../CommandDeck/openConversationTab'
import { draftKey } from '../../explorer/code/code-drafts'
import { restoreAdoptedViewState } from '../../explorer/code/view-state-registry'
import { openCodePane } from '../../explorer/openCodePane'
import { setPendingPreviewScroll } from '../../explorer/code/preview-scroll'
import { DeckNavigationContext, type DeckNavigation } from '../../frame/deck/deckNavigation'
import { openIssueTabIn, useDeckDialogs } from '../../frame/deck/useIssueSessionActions'
import { openPath } from '../../home/advanced/homeLinks'
import { openOrFocusEditorInDeck } from '../openEditorInDeck'
import { openConversationBeside, showConversation } from '../openConversationInDeck'
import type { OpenBesideInput } from '../StageDeckContext'
import type { StageApi } from '../types'
import { getPaneWindowLink } from './link'
import { specPatch, type PaneWindowMessage } from './messages'
import { applyStageApiCall, loaded, placeInSplit } from './stageApiInbox'

/** What a mounted Stage does with a forwarded open; registered by usePaneWindowHost. */
export interface DeckOpenHandlers {
  /** The deck's StageApi: a pane window's stage-api calls run here (PAN-6404 D1). */
  api: StageApi
  openBeside(input: OpenBesideInput): unknown
  openOrFocusAgentPane(conversationId: string, label: string): void
  openOrFocusEditorPane(filePath: string, label: string, citeConversationName?: string | null): void
}

const deckHandlers = new Map<string, DeckOpenHandlers>()

export function registerDeckOpenHandlers(deckKey: string, handlers: DeckOpenHandlers): () => void {
  deckHandlers.set(deckKey, handlers)
  return () => {
    if (deckHandlers.get(deckKey) === handlers) deckHandlers.delete(deckKey)
  }
}


/** What the dashboard-action messages need from the mounted inbox (PAN-6404). */
export interface PaneWindowInboxDeps {
  navigation: DeckNavigation | null
  invalidateConversations(): void
  needsYou(): readonly NeedsYouItem[]
  /** Every pending-input subject, including ones this window dismissed from its Needs-you list. */
  pendingSubjects(): readonly PendingInputSubject[]
}

const NO_DEPS: PaneWindowInboxDeps = { navigation: null, invalidateConversations: () => {}, needsYou: () => [], pendingSubjects: () => [] }

/** A same-origin dashboard path a pane window may open: never protocol-relative, never a pane window's own route. */
function isDashboardPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/popout/')
}

const activePane = (deckKey: string) => usePanesStore.getState().activePaneByWorkspace[deckKey] ?? undefined

/** Applies one message; `show` brings the deck to the screen when no Stage shows it. */
export function applyPaneWindowMessage(
  message: PaneWindowMessage,
  show: (deckKey: string) => void,
  deps: PaneWindowInboxDeps = NO_DEPS,
): void {
  const { deckKey } = message
  const handlers = deckHandlers.get(deckKey)
  /** Bring the dashboard window to the front. */
  const raise = () => {
    window.overdeckBridge?.raiseWindow?.()
    window.focus()
  }
  /** Raise the window and show the deck when no Stage shows it. */
  const reveal = () => {
    if (!handlers && deckKey !== ALL_PROJECTS_KEY) show(deckKey)
    raise()
  }
  switch (message.kind) {
    case 'spec': {
      const store = loaded(deckKey)
      const current = store.panesByWorkspace[deckKey]?.find((p) => p.paneId === message.paneId)
      if (current) store.updatePane(deckKey, message.paneId, specPatch(current, message.spec))
      return
    }
    case 'closed':
      loaded(deckKey).closePane(deckKey, message.paneId)
      return
    case 'bye':
      if (message.previewScroll !== undefined) setPendingPreviewScroll(message.paneId, message.previewScroll)
      return
    case 'adopt': {
      const store = loaded(deckKey)
      const before = store.activePaneByWorkspace[deckKey] ?? null
      placeInSplit(deckKey, before, store.addPane(deckKey, message.spec))
      reveal()
      return
    }
    case 'return-adopt': {
      const store = loaded(deckKey)
      const before = store.activePaneByWorkspace[deckKey] ?? null
      placeInSplit(deckKey, before, store.addPane(deckKey, message.spec))
      // addPane may focus a code tab already shown here, whose editor is mounted: restore it now.
      // A commit tab (PAN-6706) is read-only and keeps no draft-keyed view state.
      const { explorerRootId, explorerPath, explorerRef } = message.spec
      if (message.spec.paneType === 'code' && explorerRootId && explorerPath && !explorerRef) {
        restoreAdoptedViewState(draftKey(explorerRootId, explorerPath))
      }
      getPaneWindowLink().post({ kind: 'adopted', deckKey, paneId: message.paneId })
      reveal()
      return
    }
    case 'open-beside':
      if (handlers) handlers.openBeside(message.input)
      else {
        const before = loaded(deckKey).activePaneByWorkspace[deckKey] ?? null
        const { rootId, path, line, preview, view, fragment } = message.input
        placeInSplit(deckKey, before, openCodePane(deckKey, { rootId, path, line, preview, view, fragment }))
      }
      reveal()
      return
    case 'open-agent':
      if (handlers) handlers.openOrFocusAgentPane(message.conversationId, message.label)
      else {
        loaded(deckKey)
        showConversation(deckKey, message.conversationId, message.label)
      }
      reveal()
      return
    case 'open-editor': {
      const before = loaded(deckKey).activePaneByWorkspace[deckKey] ?? null
      if (handlers) handlers.openOrFocusEditorPane(message.filePath, message.label, message.citeConversationName)
      else openOrFocusEditorInDeck(deckKey, message.filePath, message.label, message.citeConversationName)
      placeInSplit(deckKey, before, usePanesStore.getState().activePaneByWorkspace[deckKey] ?? undefined)
      reveal()
      return
    }
    case 'stage-api':
      applyStageApiCall(deckKey, message.paneId, message.call, handlers?.api)
      reveal()
      return
    // The dashboard-action kinds below navigate on their own or open a dialog the
    // dashboard always mounts, so they only raise the window: showing the deck
    // afterwards would replace the route they just wrote.
    case 'created-conversation': {
      const { name, routeKey, label, viewMode } = message
      useCommandDeckSelection.getState().setSelectedConversation(name)
      const before = loaded(deckKey).activePaneByWorkspace[deckKey] ?? null
      if (deckKey === ALL_PROJECTS_KEY) {
        const paneId = openConversationBeside(deckKey, name, label)
        if (viewMode) usePanesStore.getState().updatePane(deckKey, paneId, { viewMode })
      } else {
        openConversationTab(deckKey, name, label, undefined, viewMode)
        placeInSplit(deckKey, before, activePane(deckKey))
      }
      deps.navigation?.openInDeck({ projectKey: deckKey, conversationRouteKey: routeKey })
      deps.invalidateConversations()
      raise()
      return
    }
    case 'select-feature': {
      const selection = useCommandDeckSelection.getState()
      selection.setSelectedFeature(message.issueId)
      selection.setSelectedConversation(null)
      const before = loaded(deckKey).activePaneByWorkspace[deckKey] ?? null
      openIssueTabIn(deckKey, message.issueId, message.issueId)
      placeInSplit(deckKey, before, activePane(deckKey))
      deps.navigation?.openInDeck({ projectKey: deckKey, issueId: message.issueId })
      useCommandDeckSelection.getState().selectSession(message.issueId, null)
      raise()
      return
    }
    case 'open-path':
      if (!isDashboardPath(message.path)) return
      openPath(message.path)
      raise()
      return
    case 'plan-dialog':
      useDeckDialogs.getState().setPlanDialogIssue(message.issue)
      raise()
      return
    case 'issue-drawer':
      useDashboardStore.getState().openIssue(message.issueId)
      raise()
      return
    case 'xbrief':
      useDashboardStore.getState().openXbriefViewer(message.issueId)
      raise()
      return
    case 'needs-you':
      openNeedsYou(message.key, deps)
      raise()
      return
    case 'hello':
    case 'dock':
    case 'adopted':
      return // presence: usePaneWindowHost and the pane window handle these
  }
}

/** The latest needs-you list, read when a needs-you message arrives (assigned in an effect, not during render). */
let latestNeedsYou: readonly NeedsYouItem[] = []
let latestPendingSubjects: readonly PendingInputSubject[] = []

/**
 * Open the item the pane window showed. The dashboard's list hides a question this
 * window dismissed, but the pane window still showed it: then reopen it from the live
 * pending subjects, as openPendingInputSubject does. An unknown or answered key does nothing.
 */
function openNeedsYou(key: string, deps: PaneWindowInboxDeps): void {
  const item = deps.needsYou().find((candidate) => candidate.key === key)
  if (item) return item.open()
  const subject = deps.pendingSubjects().find((candidate) => pendingInputItemKey(candidate) === key)
  if (subject) openPendingInputSubject(subject)
}

export function PaneWindowInbox(): null {
  const navigation = useContext(DeckNavigationContext)
  const queryClient = useQueryClient()
  const needsYou = useNeedsYouItems()
  const pendingSubjects = usePendingInputSubjects()
  useEffect(() => {
    latestNeedsYou = needsYou
  }, [needsYou])
  useEffect(() => {
    latestPendingSubjects = pendingSubjects
  }, [pendingSubjects])
  useEffect(
    () =>
      getPaneWindowLink().subscribe((message) =>
        applyPaneWindowMessage(message, (deckKey) => navigation?.openInDeck({ projectKey: deckKey }), {
          navigation,
          invalidateConversations: () => void queryClient.invalidateQueries({ queryKey: ['conversations'] }),
          needsYou: () => latestNeedsYou,
          pendingSubjects: () => latestPendingSubjects,
        }),
      ),
    [navigation, queryClient],
  )
  return null
}
