import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { usePanesStore, type WorkspacePane } from '../../../../lib/panesStore'
import { useDeckLayoutStore } from '../../../../lib/deckLayoutStore'
import { collectLeafIds, presetLayout } from '../../../../lib/paneLayout'
import { takePendingPreviewScroll } from '../../../explorer/code/preview-scroll'
import { TestDeckNavigationProvider, type DeckNavigationCall } from '../../../frame/deck/deckNavigation'
import { setPaneWindowLinkForTests } from '../link'
import { applyPaneWindowMessage, PaneWindowInbox, registerDeckOpenHandlers, type DeckOpenHandlers } from '../PaneWindowInbox'
import { useWorkDockStore } from '../../../dock/workDockStore'
import { selectThreadTerminalState, useTerminalStateStore } from '../../../terminal/terminalStateStore'
import type { StageApi } from '../../types'
import { createFakePaneWindowLink, type FakePaneWindowLink } from './fakeLink'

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
      <TestDeckNavigationProvider calls={calls}>
        <PaneWindowInbox />
      </TestDeckNavigationProvider>,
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
