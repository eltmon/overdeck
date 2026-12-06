import { screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserDictation } from './BrowserDictation'

const voice = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  resetTranscript: vi.fn(),
  partialText: '',
  committedText: '',
  isListening: false,
  error: null as string | null,
  analyserNode: null as AnalyserNode | null,
}))
let onCommitted: ((text: string) => void) | undefined

vi.mock('../../../../hooks/useVoiceTranscription', () => ({
  useVoiceTranscription: (options?: { readonly onCommitted?: (text: string) => void }) => {
    onCommitted = options?.onCommitted
    return voice
  },
}))

beforeEach(() => {
  Object.assign(voice, { partialText: '', committedText: '', isListening: false, error: null, analyserNode: null })
  voice.start.mockReset().mockResolvedValue(undefined)
  voice.stop.mockReset().mockResolvedValue('')
  voice.resetTranscript.mockReset()
})

describe('BrowserDictation', () => {
  it('sends each committed segment to the focused page field', () => {
    const chrome = fakeBrowserChrome({ ui: { dictating: true } })
    renderWithBrowserChrome(<BrowserDictation />, chrome)
    onCommitted?.('hello')
    expect(chrome.send).toHaveBeenCalledWith({ type: 'text', text: 'hello' })
  })

  it('does not send committed speech after the viewer loses control', () => {
    const chrome = fakeBrowserChrome({ canOperate: false, ui: { dictating: true } })
    renderWithBrowserChrome(<BrowserDictation />, chrome)
    onCommitted?.('hello')
    expect(chrome.send).not.toHaveBeenCalled()
  })

  it('stops and asks the viewer to take control when control is lost', async () => {
    voice.isListening = true
    const chrome = fakeBrowserChrome({ canOperate: false, ui: { dictating: true } })
    renderWithBrowserChrome(<BrowserDictation />, chrome)
    expect(screen.getByRole('status')).toHaveTextContent('Take control to dictate')
    await waitFor(() => expect(voice.stop).toHaveBeenCalledWith(false))
  })

  it('shows the voice hook error', () => {
    voice.error = 'Speech-to-text is not configured'
    const chrome = fakeBrowserChrome({ ui: { dictating: true } })
    renderWithBrowserChrome(<BrowserDictation />, chrome)
    expect(screen.getByRole('alert')).toHaveTextContent('Speech-to-text is not configured')
  })
})
