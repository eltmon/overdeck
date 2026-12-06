import type { BrowserDesignStateOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const voice = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  resetTranscript: vi.fn(),
  partialText: '',
  committedText: '',
  isListening: false,
  error: null as string | null,
  analyserNode: null,
}))
vi.mock('../../../../../../hooks/useVoiceTranscription', () => ({ useVoiceTranscription: () => voice }))
const api = vi.hoisted(() => ({ createBrowserNote: vi.fn(), uploadBrowserNoteImage: vi.fn() }))
vi.mock('../../../../../../lib/browserNotes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../lib/browserNotes')>()),
  ...api,
}))
vi.mock('sonner', () => ({ toast: vi.fn() }))

import { formatElapsed, NoteDictation } from '../NoteDictation'
import { NoteEditor } from '../NoteEditor'
import type { DesignMode } from '../useDesignMode'

// PAN-6040 (WI-23): dictating a note comment.

const state = {
  type: 'designState',
  active: true,
  tool: 'select',
  documentId: 'doc_1',
  hover: null,
  selection: [{ id: 'el_1', label: 'button#pay', rect: { x: 0, y: 0, width: 10, height: 10 } }],
  region: null,
  regions: [],
  held: null,
  anchors: [],
  styleChanges: [],
  styleSeed: null,
  unsupported: null,
  ended: null,
} satisfies BrowserDesignStateOutput

const design = { on: true, tool: 'select', state, panels: [], tabId: 'tab-1', refreshNotes: vi.fn(), deselect: vi.fn(), togglePanel: vi.fn() } as unknown as DesignMode
const comment = () => screen.getByRole('textbox', { name: 'Note comment' }) as HTMLTextAreaElement

beforeEach(() => {
  voice.start.mockReset()
  voice.stop.mockReset()
  voice.resetTranscript.mockReset()
  voice.isListening = false
  voice.error = null
  voice.partialText = ''
  api.createBrowserNote.mockReset().mockResolvedValue({})
})

afterEach(() => {
  vi.useRealTimers()
})

describe('NoteDictation', () => {
  it('starts dictation from the mic button', () => {
    render(<NoteEditor design={design} anchor={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }))
    expect(voice.start).toHaveBeenCalled()
  })

  it('Finish inserts the transcript at the cursor', async () => {
    voice.isListening = true
    voice.stop.mockResolvedValue('make it wider')
    render(<NoteEditor design={design} anchor={null} />)
    fireEvent.change(comment(), { target: { value: 'Please: please' } })
    comment().setSelectionRange(7, 7)
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    await waitFor(() => expect(comment()).toHaveValue('Please: make it wider please'))
    expect(voice.stop).toHaveBeenCalledWith()
    expect(voice.resetTranscript).toHaveBeenCalled()
  })

  it('Cancel discards the transcript', async () => {
    voice.isListening = true
    voice.stop.mockResolvedValue('')
    render(<NoteEditor design={design} anchor={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(voice.stop).toHaveBeenCalledWith(false))
    expect(comment()).toHaveValue('')
  })

  it('Add note while recording posts only after stop() resolves', async () => {
    voice.isListening = true
    const stopped = Promise.withResolvers<string>()
    voice.stop.mockReturnValue(stopped.promise)
    render(<NoteEditor design={design} anchor={null} />)
    fireEvent.change(comment(), { target: { value: 'Make it' } })
    fireEvent.click(screen.getByRole('button', { name: /Add note/ }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.createBrowserNote).not.toHaveBeenCalled()
    await act(async () => {
      stopped.resolve('wider')
      await stopped.promise
    })
    await waitFor(() => expect(api.createBrowserNote).toHaveBeenCalledTimes(1))
    expect(api.createBrowserNote.mock.calls[0]![1]).toMatchObject({ comment: 'Make it wider' })
  })

  it('shows a voice error under the comment', () => {
    voice.error = 'Speech-to-text is not configured'
    render(<NoteEditor design={design} anchor={null} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Dictation unavailable: Speech-to-text is not configured')
  })

  it('counts the recording time in m:ss', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(65)).toBe('1:05')
    vi.useFakeTimers()
    voice.isListening = true
    render(<NoteDictation voice={voice as never} onInsert={vi.fn()} />)
    act(() => vi.advanceTimersByTime(65_000))
    expect(screen.getByLabelText('Recording time')).toHaveTextContent('1:05')
  })
})
