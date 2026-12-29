import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { OutsideFileState } from '@overdeck/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ fetchOutsideFile: vi.fn(), allowFileOnce: vi.fn(), allowFolder: vi.fn() }))
vi.mock('../outsideFiles', () => calls)
const reveal = vi.hoisted(() => vi.fn())
const editor = vi.hoisted(() => ({ openInEditor: vi.fn(), usePreferredEditor: vi.fn() }))
vi.mock('../../../../lib/openInEditor', () => ({ revealInFileManager: reveal, ...editor }))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const { OutsideFileNotice } = await import('../OutsideFileNotice')

const ask: OutsideFileState = {
  state: 'ask',
  place: 'outside',
  path: '/data/real/notes.md',
  rootId: 'outside:%2Fdata%2Freal',
  name: 'notes.md',
  identity: '1:2:3',
  folder: { path: '/data/real', name: 'real' },
  mayAllow: true,
}
const allowed: OutsideFileState = { ...ask, state: 'allowed' }
const onAllowed = vi.fn()

async function show(state: OutsideFileState) {
  calls.fetchOutsideFile.mockResolvedValue(state)
  render(<OutsideFileNotice path="/data/link.md" onAllowed={onAllowed} />)
  await screen.findByTestId('outside-file-notice')
}
const button = (name: string | RegExp) => screen.queryByRole('button', { name })

beforeEach(() => {
  for (const mock of [...Object.values(calls), ...Object.values(toast), ...Object.values(editor), reveal, onAllowed]) mock.mockReset()
})
afterEach(() => {
  Reflect.deleteProperty(window, 'overdeckBridge')
})

describe('OutsideFileNotice', () => {
  it('names the real path and offers the permission buttons', async () => {
    await show(ask)
    expect(screen.getByText('This file is outside of your projects')).toBeInTheDocument()
    expect(screen.getByTestId('outside-file-path')).toHaveTextContent('/data/real/notes.md')
    expect(button('Open anyway')).toHaveAttribute('title', 'Until Overdeck restarts')
    expect(button('Always allow the folder "real"')).toBeInTheDocument()
    expect(button('Copy path')).toBeInTheDocument()
    expect(button('Show in the file manager')).toBeNull()
  })

  it('starts the editor it names only on a click, and offers none for a file that is gone (PAN-7869)', async () => {
    editor.usePreferredEditor.mockReturnValue({ id: 'cursor', label: 'Cursor' })
    await show(ask)
    expect(editor.openInEditor).not.toHaveBeenCalled()
    fireEvent.click(button('Open in Cursor')!)
    expect(editor.openInEditor).toHaveBeenCalledExactlyOnceWith('/data/real/notes.md', 'cursor')
    cleanup()
    await show({ ...ask, state: 'missing' })
    expect(button(/^Open in/)).toBeNull()
  })

  it('shows the file in the file manager only in the desktop app', async () => {
    Object.defineProperty(window, 'overdeckBridge', { value: {}, configurable: true })
    await show(ask)
    fireEvent.click(button('Show in the file manager')!)
    expect(reveal).toHaveBeenCalledWith('/data/real/notes.md')
  })

  it('sends what it showed, and passes the allowed state on', async () => {
    await show(ask)
    calls.allowFileOnce.mockResolvedValue({ changed: false, state: allowed })
    fireEvent.click(button('Open anyway')!)
    await waitFor(() => expect(onAllowed).toHaveBeenCalledWith(allowed))
    expect(calls.allowFileOnce).toHaveBeenCalledWith(ask)
    expect(calls.allowFolder).not.toHaveBeenCalled()
  })

  it('says where to remove the folder after it was allowed', async () => {
    await show(ask)
    calls.allowFolder.mockResolvedValue({ changed: false, state: allowed })
    fireEvent.click(button(/^Always allow/)!)
    await waitFor(() => expect(onAllowed).toHaveBeenCalledWith(allowed))
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('Settings → Security → Folders outside your projects'))
  })

  it('shows the new state when the file changed, and allows nothing', async () => {
    await show(ask)
    calls.allowFolder.mockResolvedValue({ changed: true, state: { ...ask, path: '/data/other/notes.md' } })
    fireEvent.click(button(/^Always allow/)!)
    expect(await screen.findByRole('alert')).toHaveTextContent('The file has changed. Check the path.')
    expect(screen.getByTestId('outside-file-path')).toHaveTextContent('/data/other/notes.md')
    expect(onAllowed).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows why the server refused the click', async () => {
    await show(ask)
    calls.allowFileOnce.mockRejectedValue(new Error('Only a person can allow this'))
    fireEvent.click(button('Open anyway')!)
    expect(await screen.findByRole('alert')).toHaveTextContent('Only a person can allow this')
    expect(button('Open anyway')).toBeEnabled()
  })

  it.each([
    ['a protected file', { ...ask, state: 'protected' as const }],
    ['a caller that is not a person', { ...ask, mayAllow: false }],
    ['a missing file', { ...ask, state: 'missing' as const }],
  ])('has no permission button for %s', async (_name, state) => {
    await show(state)
    expect(button('Open anyway')).toBeNull()
    expect(button(/^Always allow/)).toBeNull()
    expect(button('Copy path')).toBeInTheDocument()
  })

  it.each([
    ['disk' as const, 'The file is at the top of a disk, so only this file can be allowed.'],
    ['holds-home' as const, 'This folder also holds your home folder, so only this file can be allowed.'],
  ])('gives the reason instead of the folder button (%s)', async (noFolder, sentence) => {
    await show({ ...ask, folder: undefined, noFolder })
    expect(screen.getByText(sentence)).toBeInTheDocument()
    expect(button('Open anyway')).toBeInTheDocument()
    expect(button(/^Always allow/)).toBeNull()
  })

  it('says that the file was replaced after a yes', async () => {
    await show({ ...ask, replaced: true })
    expect(screen.getByText('The file was replaced after you opened it.')).toBeInTheDocument()
  })

  it('names a link in a project that leads to a file of the home folder', async () => {
    calls.fetchOutsideFile.mockResolvedValue({ ...ask, place: 'home', folder: undefined })
    render(<OutsideFileNotice rootId="project:p" path="link.md" onAllowed={onAllowed} />)
    expect(await screen.findByText('This link leads out of its folder')).toBeInTheDocument()
    expect(button('Open anyway')).toBeInTheDocument()
  })

  it('goes on at once when the file is already allowed', async () => {
    calls.fetchOutsideFile.mockResolvedValue(allowed)
    render(<OutsideFileNotice rootId="project:p" path="link.md" onAllowed={onAllowed} />)
    await waitFor(() => expect(onAllowed).toHaveBeenCalledWith(allowed))
    expect(calls.fetchOutsideFile).toHaveBeenCalledWith('link.md', 'project:p')
  })
})
