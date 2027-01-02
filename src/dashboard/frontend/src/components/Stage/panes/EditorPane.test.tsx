import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { PanRpcError, WS_METHODS, type ExplorerListDirResult } from '@overdeck/contracts'
import { EditorPane } from './EditorPane'
import { useStageDeck, StageDeckProvider, type StageDeckContextValue } from '../StageDeckContext'
import { getConversationCitations, resetCitationStore } from '../../../lib/composerCitations'
import type { StageContext } from '../types'
import type { WorkspacePane } from '../../../lib/panesStore'
import type { RootContext } from '../../explorer/rootForConversation'
import { installWorkDockFetchMock } from '../../../test-utils/strictFetchMock'
import { clearDocLinkTargetCache } from '../../chat/docLinkTargets'
import { isPaneDirty } from '../paneWindows/dirtyPanes'

// PAN-5289: the Stage mounts the work dock, which loads the project and workspace registries.
let workDockFetch: ReturnType<typeof installWorkDockFetchMock>
beforeEach(() => {
  workDockFetch = installWorkDockFetchMock()
})
afterEach(async () => {
  await workDockFetch.assertNoUnexpectedRequests()
  vi.unstubAllGlobals()
})

const wsTransportMock = vi.hoisted(() => ({
  request: vi.fn(),
  readFileAtPath: vi.fn(),
  writeFileAtPath: vi.fn(),
  getAvailableEditors: vi.fn(),
  shellOpenInEditor: vi.fn(),
}))

const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))

// PAN-5337: most tests in this file stub MarkdownTab to a passthrough so they
// stay focused on editor-pane persistence; the two document-location tests
// below flip this flag to exercise the real renderer (and its MarkdownDocLink
// routing) instead.
const markdownTabMode = vi.hoisted(() => ({ real: false }))
const rootContextMock = vi.hoisted(() => ({
  value: { projects: [], workspaces: [] } as RootContext,
}))
const rpc = vi.hoisted(() => ({ listDir: vi.fn() }))

vi.mock('../../../lib/wsTransport', () => ({
  getTransport: () => wsTransportMock,
}))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('../../explorer/outside/OutsideFileNotice', () => ({
  OutsideFileNotice: (props: { path: string; onAllowed(state: unknown): void }) => (
    <button data-testid="outside-notice" data-path={props.path} onClick={() => props.onAllowed({})} />
  ),
}))
vi.mock('../../CommandDeck/ZoneCOverviewTabs/MarkdownTab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../CommandDeck/ZoneCOverviewTabs/MarkdownTab')>()
  return {
    MarkdownTab: (props: Parameters<typeof actual.MarkdownTab>[0]) =>
      markdownTabMode.real ? <actual.MarkdownTab {...props} /> : <div data-testid="md">{props.body}</div>,
  }
})
vi.mock('../../explorer/rootForConversation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer/rootForConversation')>()),
  useRootContext: () => rootContextMock.value,
}))
vi.mock('../../explorer/explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer/explorer-rpc')>()),
  listDir: rpc.listDir,
}))
// The Stage self-heal test below mounts the full Stage (index.tsx), which
// statically imports AgentPane/TerminalDrawer — stub them out (same as
// Stage.test.tsx) so this file stays focused on editor-pane persistence.
vi.mock('./AgentPane', () => ({
  AgentPane: () => <div data-testid="agent-pane" />,
}))
vi.mock('../../terminal/TerminalDrawer', () => ({
  TerminalDrawer: () => <div data-testid="terminal-drawer" />,
}))

const ctx: StageContext = { workspaceId: 'overdeck', openPane: () => {} }
const pane = (over: Partial<WorkspacePane> = {}): WorkspacePane => ({
  paneId: 'e1',
  paneType: 'editor',
  label: 'Editor',
  createdAt: 1,
  editorFilePath: '/repo/docs/flywheel-brief.md',
  ...over,
})

beforeEach(() => {
  localStorage.clear()
  resetCitationStore()
  markdownTabMode.real = false
  rootContextMock.value = { projects: [], workspaces: [] }
  rpc.listDir.mockReset()
  clearDocLinkTargetCache()
  toastMock.error.mockReset()
  toastMock.success.mockReset()
  wsTransportMock.readFileAtPath.mockReset()
  wsTransportMock.writeFileAtPath.mockReset()
  wsTransportMock.getAvailableEditors.mockReset()
  wsTransportMock.shellOpenInEditor.mockReset()
  wsTransportMock.getAvailableEditors.mockResolvedValue({ editors: ['vscode'] })
  wsTransportMock.shellOpenInEditor.mockResolvedValue({ success: true })
  wsTransportMock.request.mockReset()
  wsTransportMock.request.mockImplementation((connect: (client: Record<string, unknown>) => unknown) =>
    connect({
      [WS_METHODS.readFileAtPath]: wsTransportMock.readFileAtPath,
      [WS_METHODS.writeFileAtPath]: wsTransportMock.writeFileAtPath,
      [WS_METHODS.getAvailableEditors]: wsTransportMock.getAvailableEditors,
      [WS_METHODS.shellOpenInEditor]: wsTransportMock.shellOpenInEditor,
    }),
  )
})

describe('EditorPane', () => {
  it('renders the loaded text in Edit and renders the draft as markdown in Preview', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: '# Hello', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })

    render(<EditorPane pane={pane()} ctx={ctx} />)

    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Text of flywheel-brief.md' })).toHaveValue('# Hello')
    })
    expect(wsTransportMock.readFileAtPath).toHaveBeenCalledWith({ path: '/repo/docs/flywheel-brief.md' })

    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByTestId('md')).toHaveTextContent('# Hello')
  })

  it('saves the draft with the last-read expectedMtimeMs and clears the dirty indicator', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'original', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })
    wsTransportMock.writeFileAtPath.mockResolvedValue({ mtimeMs: 200 })

    render(<EditorPane pane={pane()} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('original'))

    fireEvent.change(screen.getByTestId('editor-pane-textarea'), { target: { value: 'edited' } })
    expect(screen.getByTestId('editor-pane-dirty')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('editor-pane-save'))

    await waitFor(() => {
      expect(wsTransportMock.writeFileAtPath).toHaveBeenCalledWith({
        path: '/repo/docs/flywheel-brief.md',
        content: 'edited',
        expectedMtimeMs: 100,
      })
    })
    await waitFor(() => expect(screen.queryByTestId('editor-pane-dirty')).not.toBeInTheDocument())
    expect(toastMock.success).toHaveBeenCalledWith('Saved')
  })

  it('typing marks the pane dirty for the pane-window opener; saving clears it', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'original', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })
    wsTransportMock.writeFileAtPath.mockResolvedValue({ mtimeMs: 200 })

    const { unmount } = render(<EditorPane pane={pane()} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('original'))
    expect(isPaneDirty('e1')).toBe(false)

    fireEvent.change(screen.getByTestId('editor-pane-textarea'), { target: { value: 'edited' } })
    expect(isPaneDirty('e1')).toBe(true)

    fireEvent.click(screen.getByTestId('editor-pane-save'))
    await waitFor(() => expect(isPaneDirty('e1')).toBe(false))

    fireEvent.change(screen.getByTestId('editor-pane-textarea'), { target: { value: 'edited again' } })
    expect(isPaneDirty('e1')).toBe(true)
    unmount()
    expect(isPaneDirty('e1')).toBe(false)
  })

  it('saves on Ctrl/Cmd+S while the textarea is focused', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'original', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })
    wsTransportMock.writeFileAtPath.mockResolvedValue({ mtimeMs: 200 })

    render(<EditorPane pane={pane()} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('original'))
    const textarea = screen.getByTestId('editor-pane-textarea')
    fireEvent.change(textarea, { target: { value: 'edited via shortcut' } })

    // The shortcut is scoped to this pane's own DOM subtree (PAN-3260 review
    // fix) — fire it on the focused textarea, not window, so it bubbles
    // through this pane's onKeyDown the same way a real keypress would.
    fireEvent.keyDown(textarea, { key: 's', metaKey: true })

    await waitFor(() => {
      expect(wsTransportMock.writeFileAtPath).toHaveBeenCalledWith({
        path: '/repo/docs/flywheel-brief.md',
        content: 'edited via shortcut',
        expectedMtimeMs: 100,
      })
    })
  })

  it('Ctrl/Cmd+S in one split pane does not save a different dirty pane mounted alongside it', async () => {
    wsTransportMock.readFileAtPath.mockImplementation(({ path }: { path: string }) =>
      Promise.resolve({
        text: path === '/repo/docs/a.md' ? 'a original' : 'b original',
        lang: 'markdown',
        mtimeMs: 100,
        totalLines: 1,
        writable: true,
      }),
    )
    wsTransportMock.writeFileAtPath.mockResolvedValue({ mtimeMs: 200 })

    render(
      <>
        <EditorPane pane={pane({ paneId: 'e-a', editorFilePath: '/repo/docs/a.md' })} ctx={ctx} />
        <EditorPane pane={pane({ paneId: 'e-b', editorFilePath: '/repo/docs/b.md' })} ctx={ctx} />
      </>,
    )

    const textareas = await screen.findAllByTestId('editor-pane-textarea')
    await waitFor(() => {
      expect(textareas[0]).toHaveValue('a original')
      expect(textareas[1]).toHaveValue('b original')
    })

    // Both panes go dirty, but only pane B's own textarea receives the
    // shortcut — split layouts mount multiple EditorPane instances at once,
    // and the fix must not let one save the other's untouched draft.
    fireEvent.change(textareas[0], { target: { value: 'a edited' } })
    fireEvent.change(textareas[1], { target: { value: 'b edited' } })
    fireEvent.keyDown(textareas[1], { key: 's', ctrlKey: true })

    await waitFor(() => {
      expect(wsTransportMock.writeFileAtPath).toHaveBeenCalledWith({
        path: '/repo/docs/b.md',
        content: 'b edited',
        expectedMtimeMs: 100,
      })
    })
    expect(wsTransportMock.writeFileAtPath).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: '/repo/docs/a.md' }),
    )
  })

  it('shows Reload-from-disk and Overwrite on WRITE_CONFLICT; Overwrite resaves without expectedMtimeMs', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'original', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })
    wsTransportMock.writeFileAtPath.mockRejectedValueOnce(new PanRpcError({ message: 'conflict', code: 'WRITE_CONFLICT' }))

    render(<EditorPane pane={pane()} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('original'))
    fireEvent.change(screen.getByTestId('editor-pane-textarea'), { target: { value: 'edited' } })
    fireEvent.click(screen.getByTestId('editor-pane-save'))

    await waitFor(() => expect(screen.getByTestId('editor-pane-conflict')).toBeInTheDocument())

    wsTransportMock.writeFileAtPath.mockResolvedValue({ mtimeMs: 300 })
    fireEvent.click(screen.getByTestId('editor-pane-overwrite'))

    await waitFor(() => {
      expect(wsTransportMock.writeFileAtPath).toHaveBeenLastCalledWith({
        path: '/repo/docs/flywheel-brief.md',
        content: 'edited',
      })
    })
  })

  it('Reload from disk discards the draft and re-reads the file', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'original', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })
    wsTransportMock.writeFileAtPath.mockRejectedValueOnce(new PanRpcError({ message: 'conflict', code: 'WRITE_CONFLICT' }))

    render(<EditorPane pane={pane()} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('original'))
    fireEvent.change(screen.getByTestId('editor-pane-textarea'), { target: { value: 'edited' } })
    fireEvent.click(screen.getByTestId('editor-pane-save'))
    await waitFor(() => expect(screen.getByTestId('editor-pane-conflict')).toBeInTheDocument())

    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'fresh from disk', lang: 'markdown', mtimeMs: 400, totalLines: 1, writable: true })
    fireEvent.click(screen.getByTestId('editor-pane-reload'))

    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('fresh from disk'))
    expect(screen.queryByTestId('editor-pane-conflict')).not.toBeInTheDocument()
  })

  it('names the editor in the error of a file that is too large', async () => {
    wsTransportMock.readFileAtPath.mockRejectedValue(
      new PanRpcError({ message: 'File exceeds 1048576 bytes', code: 'FILE_TOO_LARGE' }),
    )

    render(<EditorPane pane={pane()} ctx={ctx} />)

    await waitFor(() => expect(screen.getByTestId('editor-pane-error')).toBeInTheDocument())
    expect(screen.getByTestId('editor-pane-error')).toHaveTextContent('File exceeds 1048576 bytes')
    expect(screen.getByTestId('editor-pane-error')).toHaveTextContent('/repo/docs/flywheel-brief.md')
    fireEvent.click(await screen.findByRole('button', { name: 'Open in VS Code' }))

    await waitFor(() => {
      expect(wsTransportMock.shellOpenInEditor).toHaveBeenCalledWith({
        cwd: '/repo/docs/flywheel-brief.md',
        editor: 'vscode',
      })
    })
  })

  it('offers no program for a file that does not exist, and starts none by itself', async () => {
    wsTransportMock.readFileAtPath.mockRejectedValue(
      new PanRpcError({ message: 'File not found', code: 'FILE_NOT_FOUND' }),
    )

    render(<EditorPane pane={pane()} ctx={ctx} />)

    await waitFor(() => expect(screen.getByTestId('editor-pane-error')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /^Open in/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeInTheDocument()
    expect(wsTransportMock.shellOpenInEditor).not.toHaveBeenCalled()
  })

  it('asks for a file outside of the projects, and shows it read only after the yes (PAN-7858)', async () => {
    wsTransportMock.readFileAtPath
      .mockRejectedValueOnce(new PanRpcError({ message: 'outside', code: 'PATH_NOT_ALLOWED' }))
      .mockResolvedValue({ text: 'outside body', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: false })
    render(<EditorPane pane={pane({ editorFilePath: '/data/a.md' })} ctx={ctx} />)

    const notice = await screen.findByTestId('outside-notice')
    expect(notice).toHaveAttribute('data-path', '/data/a.md')
    expect(screen.queryByTestId('editor-pane-error')).not.toBeInTheDocument()
    fireEvent.click(notice)

    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('outside body'))
    expect(screen.getByTestId('editor-pane-readonly-note')).toHaveTextContent('Read only, outside of your projects.')
  })

  it('renders an explicit error state without throwing when editorFilePath is missing', () => {
    render(<EditorPane pane={pane({ editorFilePath: undefined })} ctx={ctx} />)

    expect(screen.getByTestId('editor-pane-missing-path')).toBeInTheDocument()
    expect(wsTransportMock.readFileAtPath).not.toHaveBeenCalled()
  })

  it('renders a writable: false file read-only with the read-only note', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({
      text: 'outside body',
      lang: 'markdown',
      mtimeMs: 100,
      totalLines: 1,
      writable: false,
    })

    render(<EditorPane pane={pane()} ctx={ctx} />)

    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('outside body'))
    const textarea = screen.getByTestId('editor-pane-textarea')
    expect(textarea).toHaveAttribute('readonly')

    fireEvent.change(textarea, { target: { value: 'attempted edit' } })
    expect(textarea).toHaveValue('outside body')

    expect(screen.getByTestId('editor-pane-save')).toBeDisabled()
    expect(screen.getByTestId('editor-pane-readonly-note')).toHaveTextContent(
      'Read only, outside of your projects.',
    )
  })

  it('Ctrl/Cmd+S on a writable: false file sends no write', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({
      text: 'outside body',
      lang: 'markdown',
      mtimeMs: 100,
      totalLines: 1,
      writable: false,
    })

    render(<EditorPane pane={pane()} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('outside body'))
    const textarea = screen.getByTestId('editor-pane-textarea')

    fireEvent.keyDown(textarea, { key: 's', ctrlKey: true })
    fireEvent.keyDown(textarea, { key: 's', metaKey: true })

    expect(wsTransportMock.writeFileAtPath).not.toHaveBeenCalled()
  })

  it('does not show the read-only note for a writable: true file', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({
      text: 'original',
      lang: 'markdown',
      mtimeMs: 100,
      totalLines: 1,
      writable: true,
    })

    render(<EditorPane pane={pane()} ctx={ctx} />)

    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('original'))
    expect(screen.queryByTestId('editor-pane-readonly-note')).not.toBeInTheDocument()
  })
})

// PAN-5337, WI-8 — the Preview tab resolves document-relative links through
// explorerLocationForPath(filePath, rootContext), the operator's repro path
// (chat chip -> editor pane -> Preview).
describe('EditorPane Preview document location (PAN-5337)', () => {
  function listing(entries: ExplorerListDirResult['entries']): ExplorerListDirResult {
    return { entries, truncated: false, absPath: '/abs' }
  }

  it('resolves a relative link in a registered project through openBeside', async () => {
    markdownTabMode.real = true
    rootContextMock.value = { projects: [{ key: 'dfai', path: '/home/u/Projects/dfai' }], workspaces: [] }
    rpc.listDir.mockResolvedValue(
      listing([{ name: 'fort3d.md', path: 'docs/fort3d.md', kind: 'file', mtimeMs: 0, ignored: false }]),
    )
    wsTransportMock.readFileAtPath.mockResolvedValue({
      text: '[Fort](fort3d.md)',
      lang: 'markdown',
      mtimeMs: 100,
      totalLines: 1,
      writable: true,
    })
    const openBeside = vi.fn()

    render(
      <StageDeckProvider
        value={{
          deckKey: 'p',
          openOrFocusEditorPane: vi.fn(),
          openOrFocusAgentPane: vi.fn(),
          openBeside,
          openDock: vi.fn(),
        }}
      >
        <EditorPane pane={pane({ editorFilePath: '/home/u/Projects/dfai/docs/index.md' })} ctx={ctx} />
      </StageDeckProvider>,
    )

    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('[Fort](fort3d.md)'))
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))

    const link = await screen.findByRole('link', { name: 'Fort' })
    fireEvent.click(link)
    expect(openBeside).toHaveBeenCalledWith({
      rootId: 'project:dfai',
      path: 'docs/fort3d.md',
      preview: true,
      view: 'preview',
    })
  })

  it('renders relative links inert for a file outside every registered project', async () => {
    markdownTabMode.real = true
    rootContextMock.value = { projects: [{ key: 'dfai', path: '/home/u/Projects/dfai' }], workspaces: [] }
    wsTransportMock.readFileAtPath.mockResolvedValue({
      text: '[Fort](fort3d.md)',
      lang: 'markdown',
      mtimeMs: 100,
      totalLines: 1,
      writable: true,
    })

    render(<EditorPane pane={pane({ editorFilePath: '/home/u/elsewhere/notes.md' })} ctx={ctx} />)

    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('[Fort](fort3d.md)'))
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))

    expect(await screen.findByTestId('markdown-inert-link')).toBeInTheDocument()
    expect(document.querySelector('a[href="fort3d.md"]')).toBeNull()
    expect(rpc.listDir).not.toHaveBeenCalled()
  })
})

// PAN-4658 — Cite over the editor Preview.
describe('EditorPane Preview cite', () => {
  function selectTextIn(element: Element): void {
    const range = document.createRange()
    range.selectNodeContents(element)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  }

  it.each([['with', true], ['without', false]])('selecting Preview text shows Cite; Save stores a file citation; "Open conversation" is in the toast %s a deck', async (_with, hasDeck) => {
    const deck = hasDeck ? { deckKey: 'p', openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn() } : null
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'Step one\nStep two', lang: 'markdown', mtimeMs: 100, totalLines: 2, writable: true })

    render(<StageDeckProvider value={deck}><EditorPane pane={pane({ citeConversationName: 'conv-a' })} ctx={ctx} /></StageDeckProvider>)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('Step one\nStep two'))

    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    const md = screen.getByTestId('md')

    act(() => selectTextIn(md))
    fireEvent.click(screen.getByRole('button', { name: 'Cite' }))
    const commentBox = screen.getByLabelText('Citation comment')
    fireEvent.change(commentBox, { target: { value: 'Wrong step' } })
    const citeBox = commentBox.closest('div')!
    fireEvent.click(within(citeBox).getByRole('button', { name: 'Save' }))

    const citations = getConversationCitations('conv-a')
    expect(citations).toHaveLength(1)
    expect(citations[0]!.source).toEqual({ kind: 'file', path: '/repo/docs/flywheel-brief.md' })
    expect(citations[0]!.comment).toBe('Wrong step')

    expect(toastMock.success).toHaveBeenCalledWith('Citation added', expect.anything())
    const { action } = toastMock.success.mock.calls[0]![1] as { action?: { label: string; onClick: () => void } }
    expect(action?.label).toBe(hasDeck ? 'Open conversation' : undefined)
    action?.onClick()
    if (deck) expect(deck.openOrFocusAgentPane).toHaveBeenCalledWith('conv-a', 'Agent')
  })

  it('renders no Cite button when the pane has no citeConversationName', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'Step one', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })

    render(<EditorPane pane={pane()} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('Step one'))

    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    act(() => selectTextIn(screen.getByTestId('md')))

    expect(screen.queryByRole('button', { name: 'Cite' })).not.toBeInTheDocument()
  })

  it('renders no Cite button while the draft is dirty', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'Step one', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })

    render(<EditorPane pane={pane({ citeConversationName: 'conv-a' })} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('Step one'))

    fireEvent.change(screen.getByTestId('editor-pane-textarea'), { target: { value: 'edited' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    act(() => selectTextIn(screen.getByTestId('md')))

    expect(screen.queryByRole('button', { name: 'Cite' })).not.toBeInTheDocument()
  })

  it('renders no Cite button on the Edit tab', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'Step one', lang: 'markdown', mtimeMs: 100, totalLines: 1, writable: true })

    render(<EditorPane pane={pane({ citeConversationName: 'conv-a' })} ctx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('Step one'))

    expect(screen.queryByRole('button', { name: 'Cite' })).not.toBeInTheDocument()
  })
})

// Load the Stage up front, so the test does not spend its time limit on that on a busy machine.
await import('../index')

// PAN-3260 editor-pane.ac5 — the Stage self-heal effect (index.tsx's
// ISSUE_SCOPED set) must not drop 'editor' panes that carry no issueId, the
// way it drops files/commits/plan/docs panes created without one. An editor
// pane's identity is its editorFilePath, not an issue.
describe('editor pane survives the Stage self-heal effect', () => {
  it('keeps a workspace-less editor pane open across a deck mount', async () => {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'brief body', lang: 'markdown', mtimeMs: 1, totalLines: 1, writable: true })

    const [{ Stage }, { usePanesStore }, { useTerminalStateStore }, reactQuery] = await Promise.all([
      import('../index'),
      import('../../../lib/panesStore'),
      import('../../terminal/terminalStateStore'),
      import('@tanstack/react-query'),
    ])

    localStorage.clear()
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
    useTerminalStateStore.setState({ terminalStateByThreadId: {} })

    const DECK = 'overdeck'
    usePanesStore.getState().ensureHome(DECK)
    usePanesStore.getState().addPane(DECK, {
      paneType: 'editor',
      label: 'flywheel-brief.md',
      editorFilePath: '/repo/docs/flywheel-brief.md',
    })

    const qc = new reactQuery.QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <reactQuery.QueryClientProvider client={qc}>
        <Stage
          deckKey={DECK}
          renderHome={() => <div data-testid="home" />}
          renderIssue={(issueId: string) => <div data-testid="issue-overview">{issueId}</div>}
        />
      </reactQuery.QueryClientProvider>,
    )

    const tabs = screen.getAllByRole('tab')
    expect(tabs.some((t) => t.textContent?.startsWith('flywheel-brief.md'))).toBe(true)
    expect(usePanesStore.getState().panesByWorkspace[DECK].some((p) => p.paneType === 'editor')).toBe(true)

    // addPane makes the new pane active, so EditorPane mounted and started its
    // load already — wait for it to settle instead of leaving a dangling promise.
    await waitFor(() => expect(wsTransportMock.readFileAtPath).toHaveBeenCalledWith({ path: '/repo/docs/flywheel-brief.md' }))
  })
})

// PAN-4658 pane-cite-target — StageDeckContextValue.openOrFocusEditorPane now
// takes an optional citeConversationName, and the deck also exposes
// openOrFocusAgentPane. DeckProbe captures useStageDeck() so tests can drive
// the deck API directly; the HOME pane (and DeckProbe with it) unmounts as
// soon as an editor or agent pane becomes active, so calls happen inside
// act() against the previously-captured reference, not via rendered buttons.
describe('StageDeckContext — citeConversationName and openOrFocusAgentPane', () => {
  async function mountDeck(): Promise<{ captured: StageDeckContextValue }> {
    wsTransportMock.readFileAtPath.mockResolvedValue({ text: 'body', lang: 'markdown', mtimeMs: 1, totalLines: 1, writable: true })

    const [{ Stage }, { usePanesStore }, { useTerminalStateStore }, reactQuery] = await Promise.all([
      import('../index'),
      import('../../../lib/panesStore'),
      import('../../terminal/terminalStateStore'),
      import('@tanstack/react-query'),
    ])

    localStorage.clear()
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
    useTerminalStateStore.setState({ terminalStateByThreadId: {} })

    const DECK = 'overdeck'
    const ref: { captured: StageDeckContextValue | null } = { captured: null }

    function DeckProbe() {
      ref.captured = useStageDeck()
      return null
    }

    const qc = new reactQuery.QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <reactQuery.QueryClientProvider client={qc}>
        <Stage
          deckKey={DECK}
          renderHome={() => <DeckProbe />}
          renderIssue={(issueId: string) => <div data-testid="issue-overview">{issueId}</div>}
        />
      </reactQuery.QueryClientProvider>,
    )

    if (!ref.captured) throw new Error('DeckProbe did not capture useStageDeck()')
    return { captured: ref.captured }
  }

  function panesOf(usePanesStore: typeof import('../../../lib/panesStore').usePanesStore, deck = 'overdeck') {
    return usePanesStore.getState().panesByWorkspace[deck] ?? []
  }

  it('opening a new file with a cite target creates an editor pane with citeConversationName', async () => {
    const { usePanesStore } = await import('../../../lib/panesStore')
    const { captured } = await mountDeck()

    act(() => captured.openOrFocusEditorPane('/repo/a.md', 'a.md', 'conv-a'))

    const editors = panesOf(usePanesStore).filter((p) => p.paneType === 'editor')
    expect(editors).toHaveLength(1)
    expect(editors[0]!.citeConversationName).toBe('conv-a')
  })

  it('reopening the same file with a different target updates that one pane', async () => {
    const { usePanesStore } = await import('../../../lib/panesStore')
    const { captured } = await mountDeck()

    act(() => captured.openOrFocusEditorPane('/repo/a.md', 'a.md', 'conv-a'))
    act(() => captured.openOrFocusEditorPane('/repo/a.md', 'a.md', 'conv-b'))

    const editors = panesOf(usePanesStore).filter((p) => p.paneType === 'editor')
    expect(editors).toHaveLength(1)
    expect(editors[0]!.citeConversationName).toBe('conv-b')
  })

  it('reopening with null keeps the existing target', async () => {
    const { usePanesStore } = await import('../../../lib/panesStore')
    const { captured } = await mountDeck()

    act(() => captured.openOrFocusEditorPane('/repo/a.md', 'a.md', 'conv-b'))
    act(() => captured.openOrFocusEditorPane('/repo/a.md', 'a.md', null))

    const editors = panesOf(usePanesStore).filter((p) => p.paneType === 'editor')
    expect(editors).toHaveLength(1)
    expect(editors[0]!.citeConversationName).toBe('conv-b')
  })

  it('a first open with null creates a pane with no citeConversationName field', async () => {
    const { usePanesStore } = await import('../../../lib/panesStore')
    const { captured } = await mountDeck()

    act(() => captured.openOrFocusEditorPane('/repo/a.md', 'a.md', null))

    const editors = panesOf(usePanesStore).filter((p) => p.paneType === 'editor')
    expect(editors).toHaveLength(1)
    expect(editors[0]).not.toHaveProperty('citeConversationName')
  })

  it('openOrFocusAgentPane adds an agent pane for the conversation', async () => {
    const { usePanesStore } = await import('../../../lib/panesStore')
    const { captured } = await mountDeck()

    act(() => captured.openOrFocusAgentPane('conv-a', 'Agent'))

    const agents = panesOf(usePanesStore).filter((p) => p.paneType === 'agent')
    expect(agents).toHaveLength(1)
    expect(agents[0]!.conversationId).toBe('conv-a')
  })
})
