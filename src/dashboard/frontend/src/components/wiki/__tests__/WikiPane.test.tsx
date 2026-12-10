import type { WikiRef } from '@overdeck/contracts'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useDocHistoryStore } from '../../../lib/docHistory'
import { selectPanesForWorkspace, usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import { StageDeckProvider, type StageDeckContextValue } from '../../Stage/StageDeckContext'
import type { WikiViewProps } from '../WikiView'

const fakeSource = { key: 'fake' }

vi.mock('../wikiSource', () => ({ explorerWikiSource: vi.fn(() => fakeSource) }))
vi.mock('../WikiExtractControl', () => ({ WikiExtractControl: () => <div data-testid="fake-wiki-extract" /> }))
vi.mock('../WikiView', () => ({
  WikiView: (props: WikiViewProps) => (
    <div data-testid="fake-wiki-view" data-path={props.path ?? ''} data-kind={props.kind}>
      <button type="button" onClick={() => props.onNavigate('wiki/a.md')}>go a</button>
      <button type="button" onClick={() => props.onNavigate('wiki/b.md', 'usage')}>go b</button>
      <button type="button" disabled={!props.history.canBack} onClick={props.history.onBack}>back</button>
      <button type="button" disabled={!props.history.canForward} onClick={props.history.onForward}>forward</button>
      {props.onEdit ? (
        <button type="button" title={props.editTitle} onClick={() => props.onEdit?.('wiki/a.md')}>edit</button>
      ) : null}
      <button type="button" onClick={() => props.onOpenSource?.('raw/notes/a.md')}>source</button>
      <button type="button" onClick={() => props.onOpenFullViewer?.()}>full</button>
      {props.toolbarExtra}
    </div>
  ),
}))

const { WikiPane } = await import('../WikiPane')
const { openWikiPane } = await import('../openWikiPane')

const WS = 'p'
const WIKI: WikiRef = { rootId: 'knowledge:p', basePath: 'knowledge', kind: 'okf', label: 'knowledge' }

function deckValue(): StageDeckContextValue {
  return {
    deckKey: WS,
    openOrFocusEditorPane: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    openBeside: vi.fn(() => 'code-1'),
    openDock: vi.fn(),
  }
}

function Harness({ paneId, workspaceId }: { paneId: string; workspaceId: string }) {
  const pane = usePanesStore((s) => s.panesByWorkspace[workspaceId]?.find((p) => p.paneId === paneId))
  if (!pane) return null
  return <WikiPane pane={pane} ctx={{ workspaceId, openPane: vi.fn() }} />
}

function renderPane(deck: StageDeckContextValue = deckValue(), workspaceId = WS) {
  return renderPaneFor(WIKI, deck, workspaceId)
}

function renderPaneFor(wiki: WikiRef, deck: StageDeckContextValue = deckValue(), workspaceId = WS) {
  const paneId = openWikiPane(workspaceId, wiki)
  render(
    <StageDeckProvider value={deck}>
      <Harness paneId={paneId} workspaceId={workspaceId} />
    </StageDeckProvider>,
  )
  return { deck, paneId }
}

const wikiPane = (workspaceId = WS): WorkspacePane | undefined =>
  selectPanesForWorkspace(workspaceId)(usePanesStore.getState()).find((p) => p.paneType === 'wiki')

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  useDocHistoryStore.setState({ byPane: {} })
  usePanesStore.getState().ensureHome(WS)
})

describe('WikiPane', () => {
  it("navigating records history and updates the pane's page", () => {
    renderPane()
    expect(screen.getByRole('button', { name: 'back' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'go b' }))
    expect(wikiPane()?.wikiPath).toBe('wiki/b.md')
    expect(wikiPane()?.wikiFragment).toBe('usage')
    expect(screen.getByTestId('fake-wiki-view')).toHaveAttribute('data-path', 'wiki/b.md')
    expect(screen.getByRole('button', { name: 'back' })).toBeEnabled()
  })

  it('Back returns to the previous page', () => {
    renderPane()
    fireEvent.click(screen.getByRole('button', { name: 'go a' }))
    fireEvent.click(screen.getByRole('button', { name: 'go b' }))
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(wikiPane()?.wikiPath).toBe('wiki/a.md')
    expect(screen.getByRole('button', { name: 'forward' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(wikiPane()?.wikiPath).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'forward' }))
    expect(wikiPane()?.wikiPath).toBe('wiki/a.md')
  })

  it('Edit this page opens the explorer path beside the tab in the Edit view', () => {
    const { deck, paneId } = renderPane()
    const edit = screen.getByRole('button', { name: 'edit' })
    expect(edit).toHaveAttribute('title', 'Opens read-only. Edit a bundle with /okf author.')
    fireEvent.click(edit)
    expect(deck.openBeside).toHaveBeenCalledWith({
      rootId: 'knowledge:p',
      path: 'knowledge/wiki/a.md',
      view: 'edit',
      besidePaneId: paneId,
    })
  })

  it('Edit this page is not offered without a deck that opens beside', () => {
    renderPane({ ...deckValue(), openBeside: undefined })
    expect(screen.queryByRole('button', { name: 'edit' })).toBeNull()
  })

  it('a pane with no wiki root shows No wiki', () => {
    const pane = { paneId: 'w1', paneType: 'wiki', label: 'Wiki', createdAt: 0 } as WorkspacePane
    render(<WikiPane pane={pane} ctx={{ workspaceId: WS, openPane: vi.fn() }} />)
    expect(screen.getByText('No wiki')).toBeInTheDocument()
    expect(screen.queryByTestId('fake-wiki-view')).toBeNull()
  })

  it('a raw/ source opens beside the tab as a preview', () => {
    const { deck, paneId } = renderPane()
    fireEvent.click(screen.getByRole('button', { name: 'source' }))
    expect(deck.openBeside).toHaveBeenCalledWith({
      rootId: 'knowledge:p',
      path: 'knowledge/raw/notes/a.md',
      preview: true,
      besidePaneId: paneId,
    })
  })

  it('Full viewer in a pane window opens a browser tab', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    usePanesStore.getState().ensureHome('popout:p1')
    renderPane(deckValue(), 'popout:p1')
    fireEvent.click(screen.getByRole('button', { name: 'full' }))
    expect(open).toHaveBeenCalledWith('/knowledge', '_blank', 'noopener')
    open.mockRestore()
  })

  it('Full viewer in the dashboard navigates to /knowledge', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderPane()
    fireEvent.click(screen.getByRole('button', { name: 'full' }))
    expect(window.location.pathname).toBe('/knowledge')
    expect(open).not.toHaveBeenCalled()
    open.mockRestore()
    window.history.pushState({}, '', '/')
  })

  it('passes the Extract control for a bundle wiki with a deck that has conversationBeside', () => {
    const bundleWiki: WikiRef = { ...WIKI, bundle: true }
    renderPaneFor(bundleWiki, { ...deckValue(), conversationBeside: () => null })
    expect(screen.getByTestId('fake-wiki-extract')).toBeInTheDocument()
  })

  it('passes none for a plain wiki', () => {
    renderPaneFor(WIKI, { ...deckValue(), conversationBeside: () => null })
    expect(screen.queryByTestId('fake-wiki-extract')).toBeNull()
  })

  it('passes none when the deck has no conversationBeside', () => {
    const bundleWiki: WikiRef = { ...WIKI, bundle: true }
    renderPaneFor(bundleWiki, deckValue())
    expect(screen.queryByTestId('fake-wiki-extract')).toBeNull()
  })
})
