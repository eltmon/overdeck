import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome } from '../../../../test-utils/browserChrome'
import { CLIPBOARD_BLOCKED } from './BrowserContextMenu'
import { useBrowserClipboard } from './useBrowserClipboard'

// PAN-6039 (WI-30, D-10, FR-17): clipboard copy-out and rich paste.

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: toastError } }))

const withClipboard = (clipboard: Partial<Clipboard>) => Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true })
const transfer = (types: Record<string, string>) => ({ getData: (type: string) => types[type] ?? '' }) as unknown as DataTransfer

afterEach(() => vi.clearAllMocks())

describe('useBrowserClipboard', () => {
  it('sends Ctrl+C as an edit command while controlling', () => {
    const chrome = fakeBrowserChrome()
    const { result } = renderHook(() => useBrowserClipboard(chrome))
    expect(result.current.onEditShortcut('copy')).toBe(true)
    expect(chrome.send).toHaveBeenCalledWith({ type: 'editCommand', command: 'copy' })
    const watcher = fakeBrowserChrome({ canOperate: false })
    expect(renderHook(() => useBrowserClipboard(watcher)).result.current.onEditShortcut('copy')).toBe(false)
  })

  it('leaves a plain-text paste to the stream and sends a rich one', () => {
    const chrome = fakeBrowserChrome()
    const { result } = renderHook(() => useBrowserClipboard(chrome))
    expect(result.current.onRichPaste(transfer({ 'text/plain': 'x' }))).toBe(false)
    expect(chrome.send).not.toHaveBeenCalled()
    expect(result.current.onRichPaste(transfer({ 'text/plain': 'x', 'text/html': '<b>x</b>' }))).toBe(true)
    expect(chrome.send).toHaveBeenCalledWith({ type: 'paste', text: 'x', html: '<b>x</b>' })
  })

  it("writes the page's copied text to this viewer's clipboard", async () => {
    const writeText = vi.fn(async () => undefined)
    withClipboard({ writeText })
    renderHook(() => useBrowserClipboard(fakeBrowserChrome())).result.current.onClipboard({ type: 'clipboard', text: 'x' })
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('x'))
  })

  it('reports a clipboard the browser refuses', async () => {
    withClipboard({ writeText: vi.fn(async () => Promise.reject(new Error('denied'))) })
    renderHook(() => useBrowserClipboard(fakeBrowserChrome())).result.current.onClipboard({ type: 'clipboard', text: 'x' })
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(CLIPBOARD_BLOCKED))
  })
})
