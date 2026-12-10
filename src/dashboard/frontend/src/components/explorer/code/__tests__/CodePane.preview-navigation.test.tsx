/**
 * CodePane Preview in-place navigation (PAN-6389, WI-6).
 */

import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ExplorerListDirResult, ExplorerReadFileResult } from '@overdeck/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StageDeckContextValue } from '../../../Stage/StageDeckContext'

const mocks = vi.hoisted(() => ({ readFile: vi.fn(), listDir: vi.fn() }))

// PAN-5290: the header's root label reads the shared registry queries; no QueryClient in this test.
vi.mock('../../rootForConversation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rootForConversation')>()),
  useRootLabel: (rootId: string | null) => rootId,
}))

vi.mock('../../explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer-rpc')>()),
  subscribeWatchStream: () => () => {},
  readFile: mocks.readFile,
  listDir: mocks.listDir,
  writeFile: async () => ({ signature: 'saved', mtimeMs: 2 }),
}))

vi.mock('../MonacoCodeEditor', async () => {
  const React = await import('react')
  return {
    codeModelUri: (rootId: string, path: string) => `overdeck-explorer://${rootId}/${path}`,
    MonacoCodeEditor: (props: { value: string; onMount(editor: unknown): void }) => {
      React.useEffect(() => props.onMount({ setPosition: () => {}, revealLineInCenter: () => {}, focus: () => {} }), [])
      return <textarea data-testid="monaco" value={props.value} readOnly />
    },
  }
})

await import('../CodePane')
const { CodePaneSlot } = await import('../CodePaneSlot')
const { useEditWorkspaceStore } = await import('../../edit/edit-workspace-store')
const { useCodeDrafts } = await import('../code-drafts')
const { clearDocLinkTargetCache } = await import('../../../chat/docLinkTargets')
const { StageDeckProvider } = await import('../../../Stage/StageDeckContext')
const { usePanesStore, selectPanesForWorkspace } = await import('../../../../lib/panesStore')
const { useDocHistoryStore } = await import('../../../../lib/docHistory')

const WS = 'p'
const ROOT = 'project:p'

function StorePane() {
  const pane = usePanesStore(selectPanesForWorkspace(WS)).find((p) => p.paneType === 'code')!
  return <CodePaneSlot pane={pane} ctx={{ workspaceId: WS, openPane: () => {} }} />
}

function textRead(over: Partial<ExplorerReadFileResult> = {}): ExplorerReadFileResult {
  return { kind: 'text', text: '', size: 10, mtimeMs: 1, signature: 'sig-a', lang: 'markdown', writable: true, ...over }
}

function listing(entries: ExplorerListDirResult['entries']): ExplorerListDirResult {
  return { entries, truncated: false, absPath: '/abs' }
}

function deckValue(over: Partial<StageDeckContextValue> = {}): StageDeckContextValue {
  return {
    deckKey: WS,
    openOrFocusEditorPane: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    openBeside: vi.fn(),
    openDock: vi.fn(),
    ...over,
  }
}

const hadScrollIntoView = typeof Element.prototype.scrollIntoView === 'function'
if (!hadScrollIntoView) {
  // happy-dom may not define scrollIntoView.
  Element.prototype.scrollIntoView = function () {}
}

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(WS)
  usePanesStore.getState().addPane(WS, { paneType: 'code', label: 'index.md', explorerRootId: ROOT, explorerPath: 'docs/index.md' })
  useCodeDrafts.setState({ drafts: {} })
  useEditWorkspaceStore.setState({ creating: {}, active: {}, pending: {} })
  useDocHistoryStore.setState({ byPane: {} })
  mocks.readFile.mockReset()
  mocks.listDir.mockReset()
  clearDocLinkTargetCache()
})

afterEach(() => {
  if (!hadScrollIntoView) delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
})

describe('CodePane Preview in-place navigation', () => {
  it('a Preview link opens the target in Preview in the same tab', async () => {
    mocks.readFile.mockImplementation(async (_rootId: string, path: string) =>
      path === 'docs/index.md' ? textRead({ text: '[Fort](fort3d.md)' }) : textRead({ text: '# Fort' }),
    )
    mocks.listDir.mockResolvedValue(listing([{ name: 'fort3d.md', path: 'docs/fort3d.md', kind: 'file', mtimeMs: 0, ignored: false }]))
    const deck = deckValue()

    render(
      <StageDeckProvider value={deck}>
        <StorePane />
      </StageDeckProvider>,
    )

    fireEvent.click(await screen.findByRole('tab', { name: 'Preview' }))
    fireEvent.click(await screen.findByRole('link', { name: 'Fort' }))

    expect(deck.openBeside).not.toHaveBeenCalled()
    const pane = usePanesStore.getState().panesByWorkspace[WS]!.find((p) => p.paneType === 'code')
    expect(pane?.explorerPath).toBe('docs/fort3d.md')
    await screen.findByText('Fort')
    expect(screen.queryByTestId('monaco')).toBeNull()
  })

  it('Back returns to the first page in Preview', async () => {
    mocks.readFile.mockImplementation(async (_rootId: string, path: string) =>
      path === 'docs/index.md' ? textRead({ text: '[Fort](fort3d.md)' }) : textRead({ text: '# Fort' }),
    )
    mocks.listDir.mockResolvedValue(listing([{ name: 'fort3d.md', path: 'docs/fort3d.md', kind: 'file', mtimeMs: 0, ignored: false }]))
    const deck = deckValue()

    render(
      <StageDeckProvider value={deck}>
        <StorePane />
      </StageDeckProvider>,
    )

    fireEvent.click(await screen.findByRole('tab', { name: 'Preview' }))
    fireEvent.click(await screen.findByRole('link', { name: 'Fort' }))
    await screen.findByText('Fort')

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByRole('link', { name: 'Fort' })
    expect(screen.getByRole('button', { name: 'Forward' })).toBeEnabled()
  })

  it('a fragment link scrolls the target page to its heading', async () => {
    mocks.readFile.mockImplementation(async (_rootId: string, path: string) =>
      path === 'docs/index.md' ? textRead({ text: '[Roles](fort3d.md#roles)' }) : textRead({ text: '# Fort\n\n## Roles' }),
    )
    mocks.listDir.mockResolvedValue(listing([{ name: 'fort3d.md', path: 'docs/fort3d.md', kind: 'file', mtimeMs: 0, ignored: false }]))
    const deck = deckValue()
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})

    render(
      <StageDeckProvider value={deck}>
        <StorePane />
      </StageDeckProvider>,
    )

    fireEvent.click(await screen.findByRole('tab', { name: 'Preview' }))
    fireEvent.click(await screen.findByRole('link', { name: 'Roles' }))

    await screen.findByText('Roles')
    expect(scrollSpy).toHaveBeenCalled()
    const target = scrollSpy.mock.instances.find((el) => (el as Element).getAttribute('data-heading-slug') === 'roles')
    expect(target).toBeDefined()
    scrollSpy.mockRestore()
  })

  it('Back and Forward buttons show only after a link navigation', async () => {
    mocks.readFile.mockImplementation(async (_rootId: string, path: string) =>
      path === 'docs/index.md' ? textRead({ text: '[Fort](fort3d.md)' }) : textRead({ text: '# Fort' }),
    )
    mocks.listDir.mockResolvedValue(listing([{ name: 'fort3d.md', path: 'docs/fort3d.md', kind: 'file', mtimeMs: 0, ignored: false }]))
    const deck = deckValue()

    render(
      <StageDeckProvider value={deck}>
        <StorePane />
      </StageDeckProvider>,
    )

    fireEvent.click(await screen.findByRole('tab', { name: 'Preview' }))
    expect(screen.queryByTestId('code-pane-history')).toBeNull()

    fireEvent.click(await screen.findByRole('link', { name: 'Fort' }))
    await screen.findByTestId('code-pane-history')
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled()
  })

  it('a click to Edit wins over a stale pane.explorerView set by another tab', async () => {
    mocks.readFile.mockResolvedValue(textRead({ text: '# Title' }))
    const deck = deckValue()

    render(
      <StageDeckProvider value={deck}>
        <StorePane />
      </StageDeckProvider>,
    )

    fireEvent.click(await screen.findByRole('tab', { name: 'Preview' }))
    await screen.findByTestId('code-pane-markdown')
    fireEvent.click(screen.getByRole('tab', { name: 'Edit' }))
    await screen.findByTestId('monaco')

    const id = usePanesStore.getState().panesByWorkspace[WS]!.find((p) => p.paneType === 'code')!.paneId
    act(() => usePanesStore.getState().updatePane(WS, id, { explorerView: 'preview' }))
    await screen.findByTestId('code-pane-markdown')

    fireEvent.click(screen.getByRole('tab', { name: 'Edit' }))
    expect(await screen.findByTestId('monaco')).toBeTruthy()
  })
})
