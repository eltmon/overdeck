import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const rpc = vi.hoisted(() => ({ gitStage: vi.fn() }))
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('sonner', () => ({ toast: toastMock }))
const editorMock = vi.hoisted(() => ({ openInEditor: vi.fn(), usePreferredEditor: vi.fn() }))
vi.mock('../../../../lib/openInEditor', () => editorMock)
vi.mock('../../explorer-rpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../explorer-rpc')>()
  return { ...actual, gitStage: rpc.gitStage }
})

import { DialogProvider } from '../../../DialogProvider'
import { ExplorerContextMenu, type ExplorerContextMenuProps, type ExplorerMenuTarget } from '../ExplorerContextMenu'
import { buildDecorations, EMPTY_DECORATIONS } from '../../git/git-decoration'

const writeText = vi.fn()

beforeEach(() => {
  editorMock.openInEditor.mockReset()
  editorMock.usePreferredEditor.mockReturnValue({ id: 'cursor', label: 'Cursor' })
  rpc.gitStage.mockReset()
  rpc.gitStage.mockResolvedValue(undefined)
  toastMock.success.mockReset()
  toastMock.error.mockReset()
  writeText.mockReset()
  writeText.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
})

const FILE_A: ExplorerMenuTarget = { path: 'src/a.ts', kind: 'file', absPath: '/ws/src/a.ts' }
const FILE_B: ExplorerMenuTarget = { path: 'src/b.ts', kind: 'file', absPath: '/ws/src/b.ts' }

const MODIFIED = buildDecorations({ entries: [{ path: 'src/a.ts', status: 'modified', staged: false }], committed: [] })

function renderMenu(over: Partial<ExplorerContextMenuProps> = {}) {
  const props: ExplorerContextMenuProps = {
    rootId: 'issue:PAN-1',
    rootKind: 'issue',
    targets: [FILE_A],
    decorations: MODIFIED,
    onOpen: vi.fn(),
    onFindInFolder: vi.fn(),
    onGitChanged: vi.fn(),
    writable: false,
    onNewFile: vi.fn(),
    onNewFolder: vi.fn(),
    onRename: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    children: <div>tree</div>,
    ...over,
  }
  render(
    <DialogProvider>
      <ExplorerContextMenu {...props} />
    </DialogProvider>,
  )
  fireEvent.contextMenu(screen.getByText('tree'))
  return props
}

const item = (name: string) => screen.getByRole('menuitem', { name })

describe('ExplorerContextMenu', () => {
  it('offers JSON and the external editor for an xBRIEF plan only (PAN-7058)', () => {
    const onOpenAsJson = vi.fn()
    const plan: ExplorerMenuTarget = { path: 'plans/a.xbrief.json', kind: 'file', absPath: '/ws/plans/a.xbrief.json' }
    const props = renderMenu({ targets: [plan], onOpenAsJson })
    fireEvent.click(item('Open as JSON'))
    expect(onOpenAsJson).toHaveBeenCalledWith('plans/a.xbrief.json')
    expect(props.onOpen).not.toHaveBeenCalled()
    fireEvent.contextMenu(screen.getByText('tree'))
    fireEvent.click(item('Open in Cursor'))
    expect(editorMock.openInEditor).toHaveBeenCalledWith('/ws/plans/a.xbrief.json', 'cursor')
    cleanup()
    editorMock.usePreferredEditor.mockReturnValue(null)
    renderMenu({ targets: [plan], onOpenAsJson })
    expect(item('Open as JSON')).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /^Open in/ })).toBeNull()
    cleanup()
    renderMenu({ onOpenAsJson })
    expect(screen.queryByRole('menuitem', { name: 'Open as JSON' })).toBeNull()
  })

  it('discards only after the confirm dialog is accepted', async () => {
    const props = renderMenu()
    fireEvent.click(item('Discard changes'))
    expect(await screen.findByText('Discard changes?')).toBeInTheDocument()
    expect(rpc.gitStage).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(rpc.gitStage).toHaveBeenCalledWith('issue:PAN-1', ['src/a.ts'], 'discard'))
    await waitFor(() => expect(props.onGitChanged).toHaveBeenCalledTimes(1))
  })

  it('makes no call when the discard is cancelled', async () => {
    renderMenu()
    fireEvent.click(item('Discard changes'))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText('Discard changes?')).not.toBeInTheDocument())
    expect(rpc.gitStage).not.toHaveBeenCalled()
  })

  it('renders no git actions on a project root', () => {
    renderMenu({ rootId: 'project:overdeck', rootKind: 'project' })
    expect(screen.queryByRole('menuitem', { name: 'Stage' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Unstage' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Discard changes' })).toBeNull()
    expect(item('Copy relative path')).toBeInTheDocument()
  })

  it('renders no git actions on a target root, but still renders them on an issue root (PAN-6653)', () => {
    renderMenu({ rootId: 'target:overdeck:%2Fa%2Fb', rootKind: 'target' })
    expect(screen.queryByRole('menuitem', { name: 'Stage' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Unstage' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Discard changes' })).toBeNull()
    cleanup()
    renderMenu({ rootId: 'issue:PAN-1', rootKind: 'issue' })
    expect(item('Stage')).toBeInTheDocument()
  })

  it('stages a changed file and enables Unstage only for staged changes', async () => {
    const props = renderMenu()
    expect(item('Unstage')).toHaveAttribute('data-disabled')
    fireEvent.click(item('Stage'))
    await waitFor(() => expect(rpc.gitStage).toHaveBeenCalledWith('issue:PAN-1', ['src/a.ts'], 'stage'))
    await waitFor(() => expect(props.onGitChanged).toHaveBeenCalled())
  })

  it('keeps Stage enabled for a staged file, which may still have unstaged edits', () => {
    renderMenu({ decorations: buildDecorations({ entries: [{ path: 'src/a.ts', status: 'modified', staged: true }], committed: [] }) })
    expect(item('Stage')).not.toHaveAttribute('data-disabled')
    expect(item('Unstage')).not.toHaveAttribute('data-disabled')
  })

  it('disables the git actions for an unchanged file', () => {
    renderMenu({ decorations: EMPTY_DECORATIONS })
    expect(item('Stage')).toHaveAttribute('data-disabled')
    expect(item('Discard changes')).toHaveAttribute('data-disabled')
  })

  it('copies the relative paths, one per line', async () => {
    renderMenu({ targets: [FILE_A, FILE_B] })
    fireEvent.click(item('Copy relative path'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('src/a.ts\nsrc/b.ts'))
  })

  it('copies the absolute paths and toasts', async () => {
    renderMenu({ targets: [FILE_A, FILE_B] })
    fireEvent.click(item('Copy path'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/ws/src/a.ts\n/ws/src/b.ts'))
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Copied path'))
  })

  it('finds in the parent folder of a file and in a folder itself', () => {
    const props = renderMenu()
    fireEvent.click(item('Find in folder'))
    expect(props.onFindInFolder).toHaveBeenCalledWith('src')
  })

  it('opens a single file target', () => {
    const props = renderMenu()
    fireEvent.click(item('Open'))
    expect(props.onOpen).toHaveBeenCalledWith('src/a.ts')
  })

  it('shows no Open for a folder target', () => {
    renderMenu({ targets: [{ path: 'src', kind: 'dir', absPath: '/ws/src' }] })
    expect(screen.queryByRole('menuitem', { name: 'Open' })).toBeNull()
  })

  describe('write actions (PAN-5190)', () => {
    const WRITE_ITEMS = ['New file', 'New folder', 'Rename', 'Duplicate', 'Delete']

    it('renders every write action for one target in a writable issue tree', () => {
      renderMenu({ writable: true })
      for (const name of WRITE_ITEMS) expect(item(name)).toBeInTheDocument()
    })

    it('renders no write action on a project root', () => {
      renderMenu({ rootId: 'project:overdeck', rootKind: 'project', writable: false })
      for (const name of WRITE_ITEMS) expect(screen.queryByRole('menuitem', { name })).toBeNull()
    })

    it('offers only Delete for two targets, and only New for none', () => {
      renderMenu({ writable: true, targets: [FILE_A, FILE_B] })
      expect(item('Delete')).toBeInTheDocument()
      for (const name of ['New file', 'New folder', 'Rename', 'Duplicate']) expect(screen.queryByRole('menuitem', { name })).toBeNull()
    })

    it('offers New file and New folder with no target', () => {
      renderMenu({ writable: true, targets: [] })
      expect(item('New file')).toBeInTheDocument()
      expect(item('New folder')).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull()
    })

    it('routes each write item to its callback', () => {
      const rename = renderMenu({ writable: true })
      fireEvent.click(item('Rename'))
      expect(rename.onRename).toHaveBeenCalledWith('src/a.ts')
    })

    it('routes Delete with every target path', () => {
      const props = renderMenu({ writable: true, targets: [FILE_A, FILE_B] })
      fireEvent.click(item('Delete'))
      expect(props.onDelete).toHaveBeenCalledWith(['src/a.ts', 'src/b.ts'])
    })
  })
})

describe('Open in browser (PAN-6052)', () => {
  it('shows for a single .html, .pdf or .svg file and opens it', () => {
    for (const path of ['site/a.html', 'docs/a.pdf', 'img/a.svg']) {
      const props = renderMenu({ targets: [{ path, kind: 'file', absPath: `/ws/${path}` }], onOpenInBrowser: vi.fn() })
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open in browser' }))
      expect(props.onOpenInBrowser).toHaveBeenCalledWith(path)
      cleanup()
    }
  })

  it('is hidden for a .ts file, a folder and several files', () => {
    renderMenu({ targets: [FILE_A], onOpenInBrowser: vi.fn() })
    expect(screen.queryByRole('menuitem', { name: 'Open in browser' })).toBeNull()
    cleanup()
    renderMenu({ targets: [{ path: 'site', kind: 'dir', absPath: '/ws/site' }], onOpenInBrowser: vi.fn() })
    expect(screen.queryByRole('menuitem', { name: 'Open in browser' })).toBeNull()
    cleanup()
    renderMenu({
      targets: [
        { path: 'a.html', kind: 'file', absPath: '/ws/a.html' },
        { path: 'b.html', kind: 'file', absPath: '/ws/b.html' },
      ],
      onOpenInBrowser: vi.fn(),
    })
    expect(screen.queryByRole('menuitem', { name: 'Open in browser' })).toBeNull()
  })
})

describe('Browse as wiki (PAN-6388)', () => {
  const PAGE: ExplorerMenuTarget = { path: 'docs/wiki/a.md', kind: 'file', absPath: '/ws/docs/wiki/a.md' }
  const karpathy = () => ({ kind: 'karpathy' as const })

  it('offers Browse as wiki for a Markdown file in a karpathy wiki', () => {
    renderMenu({ targets: [PAGE], wikiFor: vi.fn(karpathy), onBrowseWiki: vi.fn() })
    expect(item('Browse as wiki')).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Browse in OKF' })).toBeNull()
  })

  it('offers Browse in OKF for a file in an okf wiki', () => {
    renderMenu({ targets: [PAGE], wikiFor: () => ({ kind: 'okf' }), onBrowseWiki: vi.fn() })
    expect(item('Browse in OKF')).toBeInTheDocument()
  })

  it('offers it for a folder', () => {
    const props = renderMenu({
      targets: [{ path: 'docs/wiki', kind: 'dir', absPath: '/ws/docs/wiki' }],
      wikiFor: vi.fn(karpathy),
      onBrowseWiki: vi.fn(),
    })
    fireEvent.click(item('Browse as wiki'))
    expect(props.onBrowseWiki).toHaveBeenCalledWith('docs/wiki', 'dir')
  })

  it('offers nothing for a non-Markdown file', () => {
    renderMenu({ targets: [FILE_A], wikiFor: vi.fn(karpathy), onBrowseWiki: vi.fn() })
    expect(screen.queryByRole('menuitem', { name: 'Browse as wiki' })).toBeNull()
  })

  it('offers nothing outside a wiki', () => {
    renderMenu({ targets: [PAGE], wikiFor: () => null, onBrowseWiki: vi.fn() })
    expect(screen.queryByRole('menuitem', { name: 'Browse as wiki' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Browse in OKF' })).toBeNull()
  })

  it('selecting it calls onBrowseWiki with the path and kind', () => {
    const props = renderMenu({ targets: [PAGE], wikiFor: vi.fn(karpathy), onBrowseWiki: vi.fn() })
    fireEvent.click(item('Browse as wiki'))
    expect(props.onBrowseWiki).toHaveBeenCalledWith('docs/wiki/a.md', 'file')
  })

  it('offers nothing for a multi-selection', () => {
    renderMenu({
      targets: [PAGE, { path: 'docs/wiki/b.md', kind: 'file', absPath: '/ws/docs/wiki/b.md' }],
      wikiFor: vi.fn(karpathy),
      onBrowseWiki: vi.fn(),
    })
    expect(screen.queryByRole('menuitem', { name: 'Browse as wiki' })).toBeNull()
  })
})
