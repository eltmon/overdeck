import { fireEvent, render, screen } from '@testing-library/react'
import { PanRpcError, type ExplorerReadFileResult } from '@overdeck/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ readFile: vi.fn() }))
vi.mock('../../explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer-rpc')>()),
  readFile: mocks.readFile,
}))
vi.mock('../OutsideFileNotice', () => ({
  OutsideFileNotice: (props: { path: string; rootId?: string; onAllowed(state: unknown): void }) => (
    <button data-testid="notice" data-root={props.rootId} data-path={props.path} onClick={() => props.onAllowed({})} />
  ),
}))
vi.mock('../../code/MonacoCodeEditor', () => ({
  MonacoCodeEditor: (props: { value: string; readOnly: boolean }) => <textarea data-testid="monaco" value={props.value} readOnly={props.readOnly} />,
}))
vi.mock('../../viewers/FileViewer', () => ({
  default: (props: { read: ExplorerReadFileResult }) => <div data-testid="file-viewer" data-kind={props.read.kind} />,
}))
vi.mock('../../../chat/ChatMarkdown', () => ({
  ChatMarkdown: (props: { text: string }) => <div data-testid="markdown">{props.text}</div>,
}))

const { OutsideFileView } = await import('../OutsideFileView')

const ROOT = 'outside:%2Fdata'
const read = (over: Partial<ExplorerReadFileResult> = {}): ExplorerReadFileResult => ({
  kind: 'text', text: '# Hi', size: 4, mtimeMs: 1, signature: 's', lang: 'markdown', writable: false, ...over,
})

beforeEach(() => {
  mocks.readFile.mockReset()
})

describe('OutsideFileView', () => {
  it('asks first, and reads again after the yes', async () => {
    mocks.readFile.mockRejectedValueOnce(new PanRpcError({ code: 'OUTSIDE_NOT_ALLOWED', message: 'ask' })).mockResolvedValue(read())
    render(<OutsideFileView rootId={ROOT} path="a.md" />)
    const notice = await screen.findByTestId('notice')
    expect(notice).toHaveAttribute('data-root', ROOT)
    expect(notice).toHaveAttribute('data-path', 'a.md')
    fireEvent.click(notice)
    const editor = await screen.findByTestId('monaco')
    expect(editor).toHaveValue('# Hi')
    expect(editor).toHaveAttribute('readonly')
    expect(screen.getByRole('status')).toHaveTextContent('Read only, outside of your projects')
    expect(mocks.readFile).toHaveBeenCalledTimes(2)
  })

  it('renders Markdown in the dialog', async () => {
    mocks.readFile.mockResolvedValue(read())
    render(<OutsideFileView rootId={ROOT} path="a.md" inDialog />)
    expect(await screen.findByTestId('markdown')).toHaveTextContent('# Hi')
  })

  it('shows other text in the dialog without Monaco', async () => {
    mocks.readFile.mockResolvedValue(read({ lang: 'log' }))
    render(<OutsideFileView rootId={ROOT} path="a.log" inDialog />)
    expect(await screen.findByTestId('file-viewer')).toHaveAttribute('data-kind', 'large-text')
    expect(screen.queryByTestId('monaco')).toBeNull()
  })

  it('shows a picture in the file viewer', async () => {
    mocks.readFile.mockResolvedValue(read({ kind: 'binary', text: undefined }))
    render(<OutsideFileView rootId={ROOT} path="a.png" />)
    expect(await screen.findByTestId('file-viewer')).toHaveAttribute('data-kind', 'binary')
  })

  it('says that the file is gone', async () => {
    mocks.readFile.mockRejectedValue(new PanRpcError({ code: 'NOT_FOUND', message: 'x' }))
    render(<OutsideFileView rootId={ROOT} path="a.md" />)
    expect(await screen.findByText('This file no longer exists.')).toBeInTheDocument()
  })
})
