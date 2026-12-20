import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { useCommandDeckSelection } from '../../../../lib/commandDeckSelection'
import { ALL_PROJECTS_KEY } from '../../../../lib/deckKeys'
import { usePanesStore, type WorkspacePane } from '../../../../lib/panesStore'
import type { NeedsYouItem } from '../../../../lib/selectors/needsYou'
import type { PendingInputSubject } from '../../../../lib/store'
import { useDashboardStore } from '../../../../lib/store'
import type { Issue } from '../../../../types'
import { useDeckLayoutStore } from '../../../../lib/deckLayoutStore'
import { collectLeafIds, presetLayout } from '../../../../lib/paneLayout'
import { takePendingPreviewScroll } from '../../../explorer/code/preview-scroll'
import { TestDeckNavigationProvider, type DeckNavigation, type DeckNavigationCall } from '../../../frame/deck/deckNavigation'
import { useDeckDialogs } from '../../../frame/deck/useIssueSessionActions'
import { setPaneWindowLinkForTests } from '../link'
import {
  applyPaneWindowMessage,
  PaneWindowInbox,
  registerDeckOpenHandlers,
  type DeckOpenHandlers,
  type PaneWindowInboxDeps,
} from '../PaneWindowInbox'
import { useWorkDockStore } from '../../../dock/workDockStore'
import { selectThreadTerminalState, useTerminalStateStore } from '../../../terminal/terminalStateStore'
import type { StageApi } from '../../types'
import { draftKey } from '../../../explorer/code/code-drafts'
import { registerCodeEditor, resetViewStateRegistryForTests } from '../../../explorer/code/view-state-registry'
import { createFakePaneWindowLink, type FakePaneWindowLink } from './fakeLink'

// The mounted inbox reads needs-you items; the real hook starts a dozen dashboard queries.
let mountedNeedsYou: NeedsYouItem[] = []
const openPendingInputSubject = vi.hoisted(() => vi.fn())
vi.mock('../../../../lib/navigateToDecision', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/navigateToDecision')>()),
  openPendingInputSubject,
}))
vi.mock('../../../../lib/useDecisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/useDecisions')>()),
  usePendingInputSubjects: () => [],
}))
vi.mock('../../../../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => mountedNeedsYou,
}))

const HOME = { paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true }
const CODE = {
  paneId: 'p1',
  paneType: 'code',
  label: 'overview.md',
  createdAt: 2,
  explorerRootId: 'project:proj',
  explorerPath: 'wiki/overview.md',
  explorerRevealSlug: 'intro',
}

function deckPanes(deckKey = 'proj'): WorkspacePane[] {
  return usePanesStore.getState().panesByWorkspace[deckKey] ?? []
}

type MockedApi = { deckKey: string } & { [K in Exclude<keyof StageApi, 'deckKey'>]-?: Mock<NonNullable<StageApi[K]>> }

function mockApi(): MockedApi {
  return {
    deckKey: 'proj',
    openPane: vi.fn<StageApi['openPane']>(),
    openTypedPane: vi.fn<StageApi['openTypedPane']>(),
    openIssue: vi.fn<StageApi['openIssue']>(),
    openOrFocusAgentPane: vi.fn<StageApi['openOrFocusAgentPane']>(),
    toggleTerminal: vi.fn<StageApi['toggleTerminal']>(),
    openTerminalDrawer: vi.fn<StageApi['openTerminalDrawer']>(),
    openDock: vi.fn<NonNullable<StageApi['openDock']>>(),
  }
}

function handlers(): DeckOpenHandlers & { [K in Exclude<keyof DeckOpenHandlers, 'api'>]: ReturnType<typeof vi.fn> } & { api: MockedApi } {
  return {
    api: mockApi(),
    openBeside: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    openOrFocusEditorPane: vi.fn(),
  }
}

let link: FakePaneWindowLink

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  useDeckLayoutStore.setState({ layoutByDeck: {} })
  link = createFakePaneWindowLink()
  setPaneWindowLinkForTests(link)
})

afterEach(() => {
  setPaneWindowLinkForTests(null)
})

function withQueryClient(children: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function seedLoadedDeck() {
  usePanesStore.setState({ panesByWorkspace: { proj: [HOME, CODE] as WorkspacePane[] }, activePaneByWorkspace: { proj: 'p1' } })
}

const spec = { paneType: 'code' as const, label: 'b.md', explorerRootId: 'project:proj', explorerPath: 'wiki/b.md' }

describe('applyPaneWindowMessage (PAN-6387)', () => {
  it("a spec message updates a loaded deck's pane and clears dropped fields", () => {
    seedLoadedDeck()
    applyPaneWindowMessage({ kind: 'spec', deckKey: 'proj', paneId: 'p1', spec }, vi.fn())
    const pane = deckPanes().find((p) => p.paneId === 'p1')
    expect(pane?.explorerPath).toBe('wiki/b.md')
    expect(pane?.label).toBe('b.md')
    expect(pane?.explorerRevealSlug).toBeUndefined()
    expect(pane?.createdAt).toBe(2)
  })

  it('a spec message for a deck not in memory loads it from storage and updates it', () => {
    localStorage.setItem('pan-panes:proj', JSON.stringify([HOME, CODE]))
    expect('proj' in usePanesStore.getState().panesByWorkspace).toBe(false)
    applyPaneWindowMessage({ kind: 'spec', deckKey: 'proj', paneId: 'p1', spec }, vi.fn())
    const pane = deckPanes().find((p) => p.paneId === 'p1')
    expect(pane?.explorerPath).toBe('wiki/b.md')
    expect(pane?.explorerRevealSlug).toBeUndefined()
  })

  it('closed closes the tab', () => {
    seedLoadedDeck()
    applyPaneWindowMessage({ kind: 'closed', deckKey: 'proj', paneId: 'p1' }, vi.fn())
    expect(deckPanes().some((p) => p.paneId === 'p1')).toBe(false)
  })

  it('bye stores the Preview scroll for the pane', () => {
    applyPaneWindowMessage({ kind: 'bye', deckKey: 'proj', paneId: 'p1', previewScroll: 0.4 }, vi.fn())
    expect(takePendingPreviewScroll('p1')).toBe(0.4)
  })

  it('adopt adds the pane and shows the deck when no Stage is registered', () => {
    seedLoadedDeck()
    const show = vi.fn()
    applyPaneWindowMessage({ kind: 'adopt', deckKey: 'proj', spec: { paneType: 'docs', label: 'Docs', issueId: 'PAN-1' } }, show)
    expect(deckPanes().some((p) => p.paneType === 'docs' && p.issueId === 'PAN-1')).toBe(true)
    expect(show).toHaveBeenCalledWith('proj')
  })

  it('a forwarded pane replaces the focused leaf of a split deck', () => {
    const other = { paneId: 'p2', paneType: 'code', label: 'other.md', createdAt: 3, explorerRootId: 'project:proj', explorerPath: 'other.md' }
    usePanesStore.setState({ panesByWorkspace: { proj: [HOME, CODE, other] as WorkspacePane[] }, activePaneByWorkspace: { proj: 'p2' } })
    useDeckLayoutStore.getState().setLayout('proj', presetLayout(['p1', 'p2'], 2))
    applyPaneWindowMessage(
      { kind: 'open-beside', deckKey: 'proj', input: { rootId: 'project:proj', path: 'wiki/c.md' } },
      vi.fn(),
    )
    const added = deckPanes().find((p) => p.explorerPath === 'wiki/c.md')!
    const leaves = collectLeafIds(useDeckLayoutStore.getState().getLayout('proj')!)
    expect(leaves).toEqual(['p1', added.paneId])
  })

  it('open-beside goes to the registered Stage handler and does not call show', () => {
    const h = handlers()
    const unregister = registerDeckOpenHandlers('proj', h)
    const show = vi.fn()
    const input = { rootId: 'project:proj', path: 'wiki/b.md', view: 'preview' as const }
    applyPaneWindowMessage({ kind: 'open-beside', deckKey: 'proj', input }, show)
    expect(h.openBeside).toHaveBeenCalledWith(input)
    expect(show).not.toHaveBeenCalled()
    unregister()
  })

  it('open-beside with no Stage opens a code pane at store level', () => {
    seedLoadedDeck()
    const show = vi.fn()
    applyPaneWindowMessage(
      { kind: 'open-beside', deckKey: 'proj', input: { rootId: 'project:proj', path: 'wiki/c.md', besidePaneId: 'p1' } },
      show,
    )
    expect(deckPanes().some((p) => p.paneType === 'code' && p.explorerPath === 'wiki/c.md')).toBe(true)
    expect(show).toHaveBeenCalledWith('proj')
  })

  it('open-editor with no Stage focuses an existing editor tab', () => {
    const editor = { paneId: 'e1', paneType: 'editor', label: 'brief.md', createdAt: 3, editorFilePath: '/repo/brief.md' }
    usePanesStore.setState({
      panesByWorkspace: { proj: [HOME, CODE, editor] as WorkspacePane[] },
      activePaneByWorkspace: { proj: 'p1' },
    })
    applyPaneWindowMessage({ kind: 'open-editor', deckKey: 'proj', filePath: '/repo/brief.md', label: 'brief.md' }, vi.fn())
    expect(deckPanes().filter((p) => p.paneType === 'editor')).toHaveLength(1)
    expect(usePanesStore.getState().activePaneByWorkspace.proj).toBe('e1')
  })
})

describe('PaneWindowInbox', () => {
  it('a mounted PaneWindowInbox subscribes once and unsubscribes on unmount', () => {
    const calls: DeckNavigationCall[] = []
    const { unmount } = render(
      withQueryClient(
        <TestDeckNavigationProvider calls={calls}>
          <PaneWindowInbox />
        </TestDeckNavigationProvider>,
      ),
    )
    expect(link.listenerCount()).toBe(1)
    seedLoadedDeck()
    act(() => link.deliver({ kind: 'adopt', deckKey: 'proj', spec: { paneType: 'docs', label: 'Docs', issueId: 'PAN-1' } }))
    expect(calls).toEqual([{ method: 'openInDeck', target: { projectKey: 'proj' } }])
    unmount()
    expect(link.listenerCount()).toBe(0)
  })
})

describe('applyPaneWindowMessage stage-api (PAN-6404)', () => {
  const addr = { kind: 'stage-api', deckKey: 'proj', paneId: 'p9' } as const

  it("stage-api openPane calls the mounted deck's api and reveals the dashboard", () => {
    const h = handlers()
    const unregister = registerDeckOpenHandlers('proj', h)
    const show = vi.fn()
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    applyPaneWindowMessage({ ...addr, call: { method: 'openPane', spec } }, show)
    expect(h.api.openPane).toHaveBeenCalledWith(spec)
    expect(focus).toHaveBeenCalled()
    expect(show).not.toHaveBeenCalled()
    focus.mockRestore()
    unregister()
  })

  it('stage-api calls each mounted api method; toggleTerminal only opens the drawer', () => {
    const h = handlers()
    const unregister = registerDeckOpenHandlers('proj', h)
    applyPaneWindowMessage({ ...addr, call: { method: 'openTypedPane', paneType: 'terminal', terminalId: 't1' } }, vi.fn())
    applyPaneWindowMessage({ ...addr, call: { method: 'openIssue', issueId: 'PAN-1', label: 'PAN-1' } }, vi.fn())
    applyPaneWindowMessage({ ...addr, call: { method: 'toggleTerminal' } }, vi.fn())
    applyPaneWindowMessage({ ...addr, call: { method: 'openDock', input: { tab: 'search' } } }, vi.fn())
    expect(h.api.openTypedPane).toHaveBeenCalledWith('terminal', { terminalId: 't1' })
    expect(h.api.openIssue).toHaveBeenCalledWith('PAN-1', 'PAN-1')
    expect(h.api.toggleTerminal).not.toHaveBeenCalled()
    expect(h.api.openTerminalDrawer).toHaveBeenCalledTimes(1)
    expect(h.api.openDock).toHaveBeenCalledWith({ tab: 'search' })
    unregister()
  })

  it('stage-api openPane adds the pane to the store when the deck is not mounted', () => {
    seedLoadedDeck()
    const show = vi.fn()
    applyPaneWindowMessage({ ...addr, call: { method: 'openPane', spec } }, show)
    const added = deckPanes().find((p) => p.explorerPath === 'wiki/b.md')
    expect(added).toMatchObject(spec)
    expect(usePanesStore.getState().activePaneByWorkspace.proj).toBe(added?.paneId)
    expect(show).toHaveBeenCalledWith('proj')
  })

  it('stage-api openTypedPane adds a terminal pane scoped to its terminal id when the deck is not mounted', () => {
    seedLoadedDeck()
    applyPaneWindowMessage({ ...addr, call: { method: 'openTypedPane', paneType: 'terminal', terminalId: 't1' } }, vi.fn())
    expect(deckPanes().find((p) => p.paneType === 'terminal')).toMatchObject({ label: 'terminal', terminalId: 't1' })
  })

  it('stage-api openIssue opens the issue tab when the deck is not mounted', () => {
    seedLoadedDeck()
    applyPaneWindowMessage({ ...addr, call: { method: 'openIssue', issueId: 'PAN-7', label: 'PAN-7' } }, vi.fn())
    expect(deckPanes().some((p) => p.issueId === 'PAN-7')).toBe(true)
  })

  it('stage-api toggleTerminal opens the drawer and never closes it', () => {
    const open = () => selectThreadTerminalState(useTerminalStateStore.getState().terminalStateByThreadId, 'proj').terminalOpen
    useTerminalStateStore.getState().setTerminalOpen('proj', false)
    applyPaneWindowMessage({ ...addr, call: { method: 'toggleTerminal' } }, vi.fn())
    expect(open()).toBe(true)
    applyPaneWindowMessage({ ...addr, call: { method: 'toggleTerminal' } }, vi.fn())
    expect(open()).toBe(true)
    useTerminalStateStore.getState().setTerminalOpen('proj', false)
    applyPaneWindowMessage({ ...addr, call: { method: 'openTerminalDrawer' } }, vi.fn())
    expect(open()).toBe(true)
  })

  it('stage-api openDock opens the work dock', () => {
    useWorkDockStore.setState({ byDeck: {} })
    applyPaneWindowMessage({ ...addr, call: { method: 'openDock', input: { tab: 'files' } } }, vi.fn())
    expect(useWorkDockStore.getState().byDeck.proj).toMatchObject({ open: true, tab: 'files' })
  })
})

describe('applyPaneWindowMessage dashboard actions (PAN-6404)', () => {
  const addr = { deckKey: 'proj', paneId: 'p9' } as const

  function deps(items: readonly NeedsYouItem[] = [], subjects: readonly PendingInputSubject[] = []) {
    const openInDeck = vi.fn<DeckNavigation['openInDeck']>()
    const navigation: DeckNavigation = { openInDeck, selectProject: vi.fn() }
    const invalidateConversations = vi.fn()
    const value: PaneWindowInboxDeps = { navigation, invalidateConversations, needsYou: () => items, pendingSubjects: () => subjects }
    return { openInDeck, invalidateConversations, value }
  }

  function needsYouItem(key: string): NeedsYouItem & { open: ReturnType<typeof vi.fn> } {
    return { key, kind: 'issue', open: vi.fn() } as unknown as NeedsYouItem & { open: ReturnType<typeof vi.fn> }
  }

  beforeEach(() => {
    window.history.replaceState({}, '', '/')
    useCommandDeckSelection.setState({ selectedConversation: null, selectedFeature: null })
    useDeckDialogs.setState({ planDialogIssue: null })
    useDashboardStore.setState({ xbriefViewerIssueId: null })
  })

  it('created-conversation opens the conversation tab, navigates to it and refreshes the list', () => {
    seedLoadedDeck()
    const d = deps()
    applyPaneWindowMessage({ kind: 'created-conversation', ...addr, name: 'conv-new', routeKey: '42', label: 'New chat' }, vi.fn(), d.value)
    expect(deckPanes().find((p) => p.paneType === 'agent' && p.conversationId === 'conv-new')).toBeDefined()
    expect(useCommandDeckSelection.getState().selectedConversation).toBe('conv-new')
    expect(d.openInDeck).toHaveBeenCalledWith({ projectKey: 'proj', conversationRouteKey: '42' })
    expect(d.invalidateConversations).toHaveBeenCalledTimes(1)
  })

  it('created-conversation in All projects opens the conversation beside, in its view mode', () => {
    const d = deps()
    applyPaneWindowMessage(
      { kind: 'created-conversation', deckKey: ALL_PROJECTS_KEY, paneId: 'p9', name: 'conv-all', routeKey: '7', label: 'Chat', viewMode: 'terminal' },
      vi.fn(),
      d.value,
    )
    expect(deckPanes(ALL_PROJECTS_KEY).find((p) => p.conversationId === 'conv-all')).toMatchObject({ paneType: 'agent', viewMode: 'terminal' })
    expect(d.openInDeck).toHaveBeenCalledWith({ projectKey: ALL_PROJECTS_KEY, conversationRouteKey: '7' })
  })

  it('a mounted inbox invalidates the conversations query on created-conversation', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const calls: DeckNavigationCall[] = []
    const { unmount } = render(
      withQueryClient(
        <TestDeckNavigationProvider calls={calls}>
          <PaneWindowInbox />
        </TestDeckNavigationProvider>,
        client,
      ),
    )
    seedLoadedDeck()
    act(() => link.deliver({ kind: 'created-conversation', ...addr, name: 'conv-new', routeKey: '42', label: 'New chat' }))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] })
    expect(calls).toContainEqual({ method: 'openInDeck', target: { projectKey: 'proj', conversationRouteKey: '42' } })
    unmount()
  })

  it('select-feature opens the issue tab and navigates to the cockpit', () => {
    seedLoadedDeck()
    useCommandDeckSelection.setState({ selectedConversation: 'old' })
    const d = deps()
    applyPaneWindowMessage({ kind: 'select-feature', ...addr, issueId: 'PAN-9' }, vi.fn(), d.value)
    expect(deckPanes().some((p) => p.paneType === 'issue' && p.issueId === 'PAN-9')).toBe(true)
    expect(d.openInDeck).toHaveBeenCalledWith({ projectKey: 'proj', issueId: 'PAN-9' })
    expect(useCommandDeckSelection.getState().selectedFeature).toBe('PAN-9')
    expect(useCommandDeckSelection.getState().selectedConversation).toBeNull()
  })

  it('open-path pushes the path', () => {
    applyPaneWindowMessage({ kind: 'open-path', ...addr, path: '/agents' }, vi.fn(), deps().value)
    expect(window.location.pathname).toBe('/agents')
  })

  it.each(['//evil.example', 'agents', '/popout/pane?x=1'])('open-path ignores %s', (path) => {
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    applyPaneWindowMessage({ kind: 'open-path', ...addr, path }, vi.fn(), deps().value)
    expect(window.location.pathname).toBe('/')
    expect(focus).not.toHaveBeenCalled()
    focus.mockRestore()
  })

  it('plan-dialog sets the plan dialog issue', () => {
    const issue = { id: 'PAN-3', identifier: 'PAN-3' } as unknown as Issue
    applyPaneWindowMessage({ kind: 'plan-dialog', ...addr, issue }, vi.fn(), deps().value)
    expect(useDeckDialogs.getState().planDialogIssue).toEqual(issue)
  })

  it('issue-drawer opens the drawer and leaves the deck tabs alone', () => {
    const d = deps()
    const before = deckPanes()
    applyPaneWindowMessage({ kind: 'issue-drawer', ...addr, issueId: 'PAN-4' }, vi.fn(), d.value)
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-4')
    expect(deckPanes()).toEqual(before)
    expect(d.openInDeck).not.toHaveBeenCalled()
    useDashboardStore.getState().closeIssue()
  })

  it('xbrief opens the plan viewer', () => {
    applyPaneWindowMessage({ kind: 'xbrief', ...addr, issueId: 'PAN-4' }, vi.fn(), deps().value)
    expect(useDashboardStore.getState().xbriefViewerIssueId).toBe('PAN-4')
  })

  it("needs-you runs the matching item's open and ignores an unknown key", () => {
    const a = needsYouItem('issue:PAN-1')
    const b = needsYouItem('issue:PAN-2')
    const d = deps([a, b])
    applyPaneWindowMessage({ kind: 'needs-you', ...addr, key: 'issue:PAN-2' }, vi.fn(), d.value)
    expect(b.open).toHaveBeenCalledTimes(1)
    expect(a.open).not.toHaveBeenCalled()
    expect(() => applyPaneWindowMessage({ kind: 'needs-you', ...addr, key: 'issue:nope' }, vi.fn(), d.value)).not.toThrow()
    expect(a.open).not.toHaveBeenCalled()
    expect(b.open).toHaveBeenCalledTimes(1)
  })

  it('a mounted inbox opens the needs-you item of the latest list', () => {
    const item = needsYouItem('issue:PAN-5')
    mountedNeedsYou = [item]
    const { unmount } = render(withQueryClient(<PaneWindowInbox />))
    act(() => link.deliver({ kind: 'needs-you', ...addr, key: 'issue:PAN-5' }))
    expect(item.open).toHaveBeenCalledTimes(1)
    mountedNeedsYou = []
    unmount()
  })

  it('needs-you reopens a pending subject the dashboard list hides (dismissed here), and ignores an answered one', () => {
    openPendingInputSubject.mockClear()
    const subject = { agentId: 'conv-q', source: 'conversation', kinds: ['ask-user-question'] } as unknown as PendingInputSubject
    applyPaneWindowMessage({ kind: 'needs-you', ...addr, key: 'conversation:conv-q' }, vi.fn(), deps([], [subject]).value)
    expect(openPendingInputSubject).toHaveBeenCalledWith(subject)
    applyPaneWindowMessage({ kind: 'needs-you', ...addr, key: 'conversation:gone' }, vi.fn(), deps([], [subject]).value)
    expect(openPendingInputSubject).toHaveBeenCalledTimes(1)
  })

  it('stage-api raises the dashboard and shows the deck; the dashboard actions only raise it', () => {
    seedLoadedDeck()
    const messages = [
      { kind: 'created-conversation', ...addr, name: 'c', routeKey: '1', label: 'C' },
      { kind: 'select-feature', ...addr, issueId: 'PAN-1' },
      { kind: 'issue-drawer', ...addr, issueId: 'PAN-1' },
      { kind: 'open-path', ...addr, path: '/agents' },
      { kind: 'plan-dialog', ...addr, issue: { id: 'PAN-1' } as unknown as Issue },
      { kind: 'xbrief', ...addr, issueId: 'PAN-1' },
      { kind: 'needs-you', ...addr, key: 'unknown' },
    ] as const
    for (const message of [{ kind: 'stage-api', ...addr, call: { method: 'openTerminalDrawer' } } as const, ...messages]) {
      const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
      const show = vi.fn()
      applyPaneWindowMessage(message, show, deps().value)
      expect(focus, message.kind).toHaveBeenCalledTimes(1)
      if (message.kind === 'stage-api') expect(show).toHaveBeenCalledWith('proj')
      else expect(show, message.kind).not.toHaveBeenCalled()
      focus.mockRestore()
    }
  })

  it('a forwarded path is not undone by showing the deck', () => {
    const calls: DeckNavigationCall[] = []
    const { unmount } = render(
      withQueryClient(
        <TestDeckNavigationProvider calls={calls}>
          <PaneWindowInbox />
        </TestDeckNavigationProvider>,
      ),
    )
    act(() => link.deliver({ kind: 'open-path', ...addr, path: '/agents' }))
    expect(window.location.pathname).toBe('/agents')
    expect(calls).toEqual([])
    unmount()
  })
})

describe('applyPaneWindowMessage stage-api scope (PAN-6404 review)', () => {
  const addr = { kind: 'stage-api', deckKey: 'proj' } as const

  it('openDock activates the sending tab first, so the dock shows its scope', () => {
    seedLoadedDeck()
    expect(usePanesStore.getState().activePaneByWorkspace.proj).toBe('p1')
    applyPaneWindowMessage({ ...addr, paneId: 'h', call: { method: 'openDock', input: { tab: 'files' } } }, vi.fn())
    expect(usePanesStore.getState().activePaneByWorkspace.proj).toBe('h')
    expect(useWorkDockStore.getState().byDeck.proj).toMatchObject({ open: true, tab: 'files' })
  })

  it('openDock from a mounted deck also activates the sending tab before calling its api', () => {
    seedLoadedDeck()
    const h = handlers()
    const unregister = registerDeckOpenHandlers('proj', h)
    let activeAtCall: string | undefined
    h.api.openDock.mockImplementation(() => {
      activeAtCall = usePanesStore.getState().activePaneByWorkspace.proj ?? undefined
    })
    applyPaneWindowMessage({ ...addr, paneId: 'h', call: { method: 'openDock', input: { tab: 'changes' } } }, vi.fn())
    expect(activeAtCall).toBe('h')
    unregister()
  })

  it('openDock from a tab the deck does not hold changes nothing about the active tab', () => {
    seedLoadedDeck()
    applyPaneWindowMessage({ ...addr, paneId: 'nope', call: { method: 'openDock', input: { tab: 'files' } } }, vi.fn())
    expect(usePanesStore.getState().activePaneByWorkspace.proj).toBe('p1')
  })

  it("openPane of an existing wiki tab refreshes its bundle flag, as openWikiPane does", () => {
    const wiki = { paneId: 'w1', paneType: 'wiki', label: 'Knowledge', createdAt: 3, wikiRootId: 'project:proj', wikiBasePath: 'knowledge' }
    usePanesStore.setState({ panesByWorkspace: { proj: [HOME, wiki] as WorkspacePane[] }, activePaneByWorkspace: { proj: 'h' } })
    const spec = { paneType: 'wiki' as const, label: 'Knowledge', wikiRootId: 'project:proj', wikiBasePath: 'knowledge', wikiBundle: true }
    applyPaneWindowMessage({ ...addr, paneId: 'p9', call: { method: 'openPane', spec } }, vi.fn())
    const panes = deckPanes().filter((p) => p.paneType === 'wiki')
    expect(panes).toHaveLength(1)
    expect(panes[0]).toMatchObject({ paneId: 'w1', wikiBundle: true })
  })
})

describe('applyPaneWindowMessage review fixes, round 2 (PAN-6404)', () => {
  const addr = { deckKey: 'proj', paneId: 'p9' } as const
  const OTHER = { paneId: 'p2', paneType: 'code', label: 'other.md', createdAt: 3, explorerRootId: 'project:proj', explorerPath: 'other.md' }

  function splitDeck() {
    usePanesStore.setState({ panesByWorkspace: { proj: [HOME, CODE, OTHER] as WorkspacePane[] }, activePaneByWorkspace: { proj: 'p2' } })
    useDeckLayoutStore.getState().setLayout('proj', presetLayout(['p1', 'p2'], 2))
  }
  const leaves = () => collectLeafIds(useDeckLayoutStore.getState().getLayout('proj')!)

  it('created-conversation puts the new tab into a split deck in place of the focused leaf', () => {
    splitDeck()
    applyPaneWindowMessage({ kind: 'created-conversation', ...addr, name: 'conv-s', routeKey: '5', label: 'Chat' }, vi.fn())
    const added = deckPanes().find((p) => p.conversationId === 'conv-s')!
    expect(leaves()).toEqual(['p1', added.paneId])
  })

  it('select-feature puts the issue tab into a split deck in place of the focused leaf', () => {
    splitDeck()
    applyPaneWindowMessage({ kind: 'select-feature', ...addr, issueId: 'PAN-8' }, vi.fn())
    const added = deckPanes().find((p) => p.paneType === 'issue' && p.issueId === 'PAN-8')!
    expect(leaves()).toEqual(['p1', added.paneId])
  })

  it('return-adopt adds the tab and confirms with adopted for the sending window', () => {
    seedLoadedDeck()
    const spec = { paneType: 'docs' as const, label: 'Docs', issueId: 'PAN-1' }
    applyPaneWindowMessage({ kind: 'return-adopt', ...addr, spec }, vi.fn())
    expect(deckPanes().some((p) => p.paneType === 'docs' && p.issueId === 'PAN-1')).toBe(true)
    expect(link.posted).toContainEqual({ kind: 'adopted', deckKey: 'proj', paneId: 'p9' })
  })

  it("return-adopt of a code tab the deck already shows restores its mounted editor's view state", () => {
    seedLoadedDeck()
    resetViewStateRegistryForTests()
    const key = draftKey('project:proj', 'wiki/overview.md')
    const restoreViewState = vi.fn()
    const unregister = registerCodeEditor(key, {
      saveViewState: () => null,
      restoreViewState,
      hasTextFocus: () => false,
      focus: vi.fn(),
    } as unknown as Parameters<typeof registerCodeEditor>[1])
    localStorage.setItem(`overdeck.pane-view-state:adopt:${key}`, JSON.stringify({ viewState: { cursor: 40 }, focused: false, savedAt: Date.now() }))
    const spec = { paneType: 'code' as const, label: 'overview.md', explorerRootId: 'project:proj', explorerPath: 'wiki/overview.md' }
    applyPaneWindowMessage({ kind: 'return-adopt', ...addr, spec }, vi.fn())
    expect(deckPanes().filter((p) => p.explorerPath === 'wiki/overview.md')).toHaveLength(1)
    expect(restoreViewState).toHaveBeenCalledWith({ cursor: 40 })
    expect(localStorage.getItem(`overdeck.pane-view-state:adopt:${key}`)).toBeNull()
    unregister()
  })
})
