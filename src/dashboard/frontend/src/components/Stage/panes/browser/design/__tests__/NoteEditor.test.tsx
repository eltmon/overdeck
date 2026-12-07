import type { BrowserDesignStateOutput } from '@overdeck/contracts'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  createBrowserNote: vi.fn(),
  uploadBrowserNoteImage: vi.fn(),
}))
vi.mock('../../../../../../lib/browserNotes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../lib/browserNotes')>()),
  ...api,
}))
vi.mock('sonner', () => ({ toast: vi.fn() }))

import { toast } from 'sonner'

import { BrowserNotesApiError } from '../../../../../../lib/browserNotes'
import { NOTES_FULL_MESSAGE, NoteEditor, placeBeside, SCREENSHOT_FAILED_TOAST } from '../NoteEditor'
import { RegionBar, regionSummary } from '../RegionBar'
import type { DesignMode } from '../useDesignMode'

// PAN-6040 (WI-18): the note editor and the Region bar.

const state: BrowserDesignStateOutput = {
  type: 'designState',
  active: true,
  tool: 'select',
  documentId: 'doc_1',
  hover: null,
  selection: [{ id: 'el_1', label: 'button#pay', rect: { x: 400, y: 200, width: 120, height: 40 } }],
  region: null,
  regions: [],
  held: null,
  anchors: [],
  styleChanges: [],
  styleSeed: null,
  unsupported: null,
  ended: null,
}

const design = (over: Partial<DesignMode> = {}): DesignMode =>
  ({
    on: true,
    tool: 'select',
    state,
    notes: [],
    panels: [],
    seeThrough: false,
    tabId: 'tab-1',
    start: vi.fn(),
    stop: vi.fn(),
    setTool: vi.fn(),
    togglePanel: vi.fn(),
    deselect: vi.fn(),
    clear: vi.fn(),
    refreshNotes: vi.fn(),
    onOutput: vi.fn(),
    onControl: vi.fn(),
    handleKeyDown: vi.fn(),
    handleKeyUp: vi.fn(),
    sendRequest: null,
    requestSend: vi.fn(),
    ...over,
  }) as DesignMode

const comment = () => screen.getByRole('textbox', { name: 'Note comment' })

beforeEach(() => {
  api.createBrowserNote.mockReset().mockResolvedValue({})
  api.uploadBrowserNoteImage.mockReset()
})

describe('NoteEditor', () => {
  it('adds the note on Enter with Change and Suggestion by default', async () => {
    const mode = design()
    render(<NoteEditor design={mode} anchor={null} />)
    fireEvent.change(comment(), { target: { value: 'Make it wider' } })
    fireEvent.keyDown(comment(), { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(api.createBrowserNote).toHaveBeenCalledTimes(1))
    expect(api.createBrowserNote).toHaveBeenCalledWith('tab-1', {
      comment: 'Make it wider',
      intent: 'change',
      priority: 'suggestion',
      selection: ['el_1'],
      regionIds: [],
      imageIds: [],
    })
    await waitFor(() => expect(mode.refreshNotes).toHaveBeenCalled())
    expect(comment()).toHaveValue('')
  })

  it('sends the chosen intent and priority', async () => {
    render(<NoteEditor design={design()} anchor={null} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Fix' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Blocking' }))
    fireEvent.click(screen.getByRole('button', { name: /Add note/ }))
    await waitFor(() => expect(api.createBrowserNote).toHaveBeenCalled())
    expect(api.createBrowserNote.mock.calls[0]![1]).toMatchObject({ intent: 'fix', priority: 'blocking' })
  })

  it('lets Shift+Enter break the line without adding the note', () => {
    render(<NoteEditor design={design()} anchor={null} />)
    const notPrevented = fireEvent.keyDown(comment(), { key: 'Enter', code: 'Enter', shiftKey: true })
    expect(notPrevented).toBe(true)
    expect(api.createBrowserNote).not.toHaveBeenCalled()
  })

  it('refuses a 2001st character', () => {
    render(<NoteEditor design={design()} anchor={null} />)
    expect(comment()).toHaveAttribute('maxLength', '2000')
    fireEvent.change(comment(), { target: { value: 'x'.repeat(2001) } })
    expect((comment() as HTMLTextAreaElement).value).toHaveLength(2000)
  })

  it('uploads a pasted PNG and shows its name', async () => {
    api.uploadBrowserNoteImage.mockResolvedValue({ id: 'img-1', name: 'shot.png', path: '/x/shot.png', mimeType: 'image/png' })
    render(<NoteEditor design={design()} anchor={null} />)
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' })
    fireEvent.paste(comment(), { clipboardData: { files: [file], getData: () => '' } })
    await waitFor(() => expect(screen.getByRole('list', { name: 'Attached images' })).toHaveTextContent('shot.png'))
    expect(api.uploadBrowserNoteImage).toHaveBeenCalledWith('tab-1', file, 'shot.png')
    fireEvent.keyDown(comment(), { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(api.createBrowserNote).toHaveBeenCalled())
    expect(api.createBrowserNote.mock.calls[0]![1]).toMatchObject({ imageIds: ['img-1'] })
  })

  it('uploads at most 8 images from one paste of 9', async () => {
    api.uploadBrowserNoteImage.mockReset().mockImplementation(async (_tab: string, _file: File, name: string) => ({ id: name, name, path: `/x/${name}`, mimeType: 'image/png' }))
    render(<NoteEditor design={design()} anchor={null} />)
    const files = Array.from({ length: 9 }, (_, index) => new File([new Uint8Array([137, 80, 78, 71])], `shot-${index}.png`, { type: 'image/png' }))
    fireEvent.paste(comment(), { clipboardData: { files, getData: () => '' } })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('A note holds at most 8 images.'))
    expect(api.uploadBrowserNoteImage).toHaveBeenCalledTimes(8)
  })

  it('toasts when the host kept the note without its screenshot', async () => {
    vi.mocked(toast).mockReset()
    api.createBrowserNote.mockResolvedValue({ screenshotFailed: true })
    render(<NoteEditor design={design()} anchor={null} />)
    fireEvent.keyDown(comment(), { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(toast).toHaveBeenCalledWith(SCREENSHOT_FAILED_TOAST))
  })

  it('Send now adds the note, then asks the tray to send it (PAN-6041)', async () => {
    api.createBrowserNote.mockResolvedValue({ id: 'note-9', screenshotFailed: false })
    const mode = design()
    render(<NoteEditor design={mode} anchor={null} />)
    fireEvent.change(comment(), { target: { value: 'Make it wider' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }))
    await waitFor(() => expect(mode.requestSend).toHaveBeenCalledWith(['note-9']))
    expect(api.createBrowserNote).toHaveBeenCalledTimes(1)
    expect(api.createBrowserNote.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(mode.requestSend).mock.invocationCallOrder[0]!)
  })

  it('Ctrl+Enter adds the note and asks to send it, Enter only adds it (PAN-6041)', async () => {
    api.createBrowserNote.mockResolvedValue({ id: 'note-7', screenshotFailed: false })
    const mode = design()
    render(<NoteEditor design={mode} anchor={null} />)
    fireEvent.keyDown(comment(), { key: 'Enter', code: 'Enter', ctrlKey: true })
    await waitFor(() => expect(mode.requestSend).toHaveBeenCalledWith(['note-7']))
    vi.mocked(mode.requestSend).mockClear()
    fireEvent.keyDown(comment(), { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(api.createBrowserNote).toHaveBeenCalledTimes(2))
    expect(mode.requestSend).not.toHaveBeenCalled()
  })

  it('shows the per-page limit for a notes_full refusal', async () => {
    api.createBrowserNote.mockRejectedValue(new BrowserNotesApiError(409, 'notes_full', 'Too many notes'))
    render(<NoteEditor design={design()} anchor={null} />)
    fireEvent.keyDown(comment(), { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(NOTES_FULL_MESSAGE))
  })

  it('removes a target from its chip', () => {
    const mode = design()
    render(<NoteEditor design={mode} anchor={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove button#pay' }))
    expect(mode.deselect).toHaveBeenCalledWith('el_1')
  })
})

describe('placeBeside', () => {
  it('opens left of the selection when it fits there, else on the right', () => {
    const pane = { width: 1200, height: 800 }
    expect(placeBeside({ left: 600, top: 300, width: 100, height: 40 }, pane, 300)).toEqual({ left: 256, top: 270 })
    expect(placeBeside({ left: 100, top: 300, width: 100, height: 40 }, pane, 300)).toEqual({ left: 214, top: 270 })
  })

  it('stays inside the pane', () => {
    expect(placeBeside({ left: 10, top: 700, width: 900, height: 40 }, { width: 1000, height: 800 }, 300)).toEqual({ left: 662, top: 490 })
  })
})

describe('RegionBar', () => {
  it('counts elements, else regions, and offers Add a note and Clear', () => {
    expect(regionSummary(3, 0)).toBe('3 elements')
    expect(regionSummary(1, 0)).toBe('1 element')
    expect(regionSummary(0, 1)).toBe('1 region')
    const onAddNote = vi.fn()
    const onClear = vi.fn()
    render(<RegionBar elements={3} regions={0} anchor={null} onAddNote={onAddNote} onClear={onClear} />)
    expect(screen.getByRole('group', { name: 'Region' })).toHaveTextContent('3 elements')
    fireEvent.click(screen.getByRole('button', { name: 'Add a note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(onAddNote).toHaveBeenCalled()
    expect(onClear).toHaveBeenCalled()
  })
})
