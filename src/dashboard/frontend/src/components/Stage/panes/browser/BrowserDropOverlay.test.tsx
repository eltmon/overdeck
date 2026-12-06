import { act, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserDropOverlay } from './BrowserDropOverlay'
import { useBrowserDrop, useBrowserDropStore } from './useBrowserDrop'

// PAN-6039 (WI-31, D-19, FR-17): dropping files on the stream.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}))

let posts: Array<{ readonly url: string; readonly files: string[]; readonly headers: Record<string, string> }>

beforeEach(() => {
  posts = []
  useBrowserDropStore.setState({ byPane: {} })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const form = init.body as FormData
      posts.push({ url, files: form.getAll('file').map((file) => (file as File).name), headers: init.headers as Record<string, string> })
      return new Response(null, { status: 204 })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('browser drop', () => {
  it('says what a drop does while files are over the stream', () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserDropOverlay />, chrome)
    const { result } = renderHook(() => useBrowserDrop(chrome))
    act(() => result.current.onDragState(true))
    expect(screen.getByRole('status').textContent).toBe('Drop to give these files to the page')
    act(() => result.current.onDragState(false))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('starts the drop at the page point and posts the files once the ticket arrives', async () => {
    const chrome = fakeBrowserChrome()
    const { result } = renderHook(() => useBrowserDrop(chrome))
    const file = new File(['abc'], 'notes.txt', { type: 'text/plain' })
    act(() => result.current.onDropFiles([file], { x: 40, y: 50 }))
    expect(chrome.send).toHaveBeenCalledWith({ type: 'dropStart', x: 40, y: 50, count: 1 })
    expect(posts).toEqual([])
    act(() => result.current.onDropTicket({ type: 'dropTicket', id: 'drop-1', expiresAt: 'x' }))
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toMatchObject({ url: '/api/browser/tabs/tab-1/drop/drop-1', files: ['notes.txt'] })
    expect(posts[0]!.headers).toEqual({ 'x-overdeck-csrf-token': 'csrf' })
  })

  it('asks a viewer that does not control the tab to take control, and sends nothing', () => {
    const chrome = fakeBrowserChrome({ canOperate: false })
    renderWithBrowserChrome(<BrowserDropOverlay />, chrome)
    const { result } = renderHook(() => useBrowserDrop(chrome))
    act(() => result.current.onDragState(true))
    expect(screen.getByRole('status').textContent).toBe('Take control to drop files')
    act(() => result.current.onDropFiles([new File(['a'], 'a.txt')], { x: 1, y: 1 }))
    expect(chrome.send).not.toHaveBeenCalled()
    expect(posts).toEqual([])
    expect(screen.getByRole('alert').textContent).toBe('Take control to drop files')
  })
})
