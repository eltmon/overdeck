import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePanesStore, type WorkspacePane } from '../../../../lib/panesStore'
import { useDeckLayoutStore } from '../../../../lib/deckLayoutStore'
import { collectLeafIds, presetLayout } from '../../../../lib/paneLayout'
import { takePendingPreviewScroll } from '../../../explorer/code/preview-scroll'
import { TestDeckNavigationProvider, type DeckNavigationCall } from '../../../frame/deck/deckNavigation'
import { setPaneWindowLinkForTests } from '../link'
import { applyPaneWindowMessage, PaneWindowInbox, registerDeckOpenHandlers, type DeckOpenHandlers } from '../PaneWindowInbox'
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

function handlers(): DeckOpenHandlers & { [K in keyof DeckOpenHandlers]: ReturnType<typeof vi.fn> } {
  return { openBeside: vi.fn(), openOrFocusAgentPane: vi.fn(), openOrFocusEditorPane: vi.fn() }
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
