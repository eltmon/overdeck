import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf-test' })),
}))

import { useExplorerStore } from '../../../explorer/explorerStore'
import { fakeBrowserChrome } from '../../../../test-utils/browserChrome'
import { FOLDERS_NOT_DROPPED, useBrowserDrop, useBrowserDropStore } from './useBrowserDrop'

// PAN-6052 (P16) WI-B7 (ORCA-54, D-16): explorer files dropped on the page. fetch is stubbed.

interface Call {
  readonly url: string
  readonly method: string
  readonly files: string[]
}

let calls: Call[]

beforeEach(() => {
  calls = []
  useBrowserDropStore.setState({ byPane: {} })
  useExplorerStore.setState({
    roots: {
      'issue:PAN-1': {
        dirs: {
          '': {
            status: 'loaded',
            truncated: false,
            absPath: '/w',
            entries: [
              { name: 'docs', path: 'docs', kind: 'dir', mtimeMs: 0, ignored: false },
              { name: 'a.txt', path: 'a.txt', kind: 'file', mtimeMs: 0, ignored: false },
            ],
          },
        },
      },
    } as never,
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const files = init.body instanceof FormData ? (init.body.getAll('file') as File[]).map((file) => file.name) : []
      calls.push({ url, method: init.method ?? 'GET', files })
      if (url.startsWith('/api/explorer/download')) return new Response(new Blob(['x'], { type: 'text/plain' }))
      return new Response(null, { status: 204 })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const ticket = { type: 'dropTicket' as const, id: 'drop-1', expiresAt: '2026-12-06T10:15:05.000Z' }

describe('dropping explorer files', () => {
  it('fetches both files from the explorer and sends them in one ticketed drop', async () => {
    const chrome = fakeBrowserChrome()
    const { result } = renderHook(() => useBrowserDrop(chrome))
    act(() => result.current.onDropExplorer({ rootId: 'issue:PAN-1', paths: ['a.txt', 'img/b.png'] }, { x: 10, y: 20 }))
    await waitFor(() => expect(chrome.send).toHaveBeenCalledWith({ type: 'dropStart', x: 10, y: 20, count: 2 }))
    expect(calls.map((call) => call.url)).toEqual([
      '/api/explorer/download?root=issue%3APAN-1&path=a.txt',
      '/api/explorer/download?root=issue%3APAN-1&path=img%2Fb.png',
    ])
    act(() => result.current.onDropTicket(ticket))
    await waitFor(() => expect(calls.at(-1)).toEqual({ url: '/api/browser/tabs/tab-1/drop/drop-1', method: 'POST', files: ['a.txt', 'b.png'] }))
  })

  it('skips a folder and says why', async () => {
    const chrome = fakeBrowserChrome()
    const { result } = renderHook(() => useBrowserDrop(chrome))
    act(() => result.current.onDropExplorer({ rootId: 'issue:PAN-1', paths: ['docs'] }, { x: 1, y: 1 }))
    expect(useBrowserDropStore.getState().byPane['pane-1']?.notice).toBe(FOLDERS_NOT_DROPPED)
    expect(FOLDERS_NOT_DROPPED).toBe("Folders can't be dropped on a page.")
    expect(chrome.send).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('still drops desktop files through the same path', async () => {
    const chrome = fakeBrowserChrome()
    const { result } = renderHook(() => useBrowserDrop(chrome))
    act(() => result.current.onDropFiles([new File(['y'], 'report.pdf')], { x: 5, y: 6 }))
    expect(chrome.send).toHaveBeenCalledWith({ type: 'dropStart', x: 5, y: 6, count: 1 })
    act(() => result.current.onDropTicket(ticket))
    await waitFor(() => expect(calls).toEqual([{ url: '/api/browser/tabs/tab-1/drop/drop-1', method: 'POST', files: ['report.pdf'] }]))
  })
})
