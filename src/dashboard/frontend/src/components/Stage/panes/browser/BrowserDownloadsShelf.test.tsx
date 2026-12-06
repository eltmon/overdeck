import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react'
import type { RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserDownloadsShelf, formatBytes } from './BrowserDownloadsShelf'
import type { BrowserStreamHandle } from './BrowserStreamView'
import { useBrowserChrome } from './useBrowserChrome'

// PAN-6039 (WI-28, FR-11): the downloads shelf.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))
vi.mock('../../../Settings/browser/browserSettingsApi', () => ({ useBrowserSettings: () => ({ data: undefined }) }))

const item = (over: Record<string, unknown> = {}) => ({
  id: 'dl-1',
  fileName: 'report.pdf',
  url: 'https://a.test/report.pdf',
  state: 'inProgress' as const,
  sizeBytes: null,
  startedAt: '2026-12-05T00:00:00.000Z',
  completedAt: null,
  error: null,
  ...over,
})

let calls: Array<{ readonly url: string; readonly method: string }>
beforeEach(() => {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET' })
      return new Response(null, { status: 204 })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('BrowserDownloadsShelf', () => {
  it('shows a download in progress with Cancel', async () => {
    renderWithBrowserChrome(<BrowserDownloadsShelf />, fakeBrowserChrome({ downloads: [item()] }))
    expect(screen.getByText('Downloading…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/browser/tabs/tab-1/downloads/dl-1/cancel', method: 'POST' }))
  })

  it('offers a finished file to this device and shows it in its folder', async () => {
    renderWithBrowserChrome(<BrowserDownloadsShelf />, fakeBrowserChrome({ downloads: [item({ state: 'completed', sizeBytes: 2048 })] }))
    const save = screen.getByRole('link', { name: 'Save to this device' })
    expect(save.getAttribute('href')).toBe('/api/browser/tabs/tab-1/downloads/dl-1')
    expect(save.hasAttribute('download')).toBe(true)
    expect(screen.getByText('2.0 KB')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show in folder' }))
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/browser/tabs/tab-1/downloads/dl-1/reveal', method: 'POST' }))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss report.pdf' }))
    expect(screen.queryByText('report.pdf')).toBeNull()
  })

  it('shows why a download failed', () => {
    renderWithBrowserChrome(<BrowserDownloadsShelf />, fakeBrowserChrome({ downloads: [item({ state: 'failed', error: 'Network error' })] }))
    expect(screen.getByText('Network error')).toBeTruthy()
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  it('opens when a downloads output adds an item', () => {
    const streamRef = { current: null } as RefObject<BrowserStreamHandle | null>
    const { result } = renderHook(() =>
      useBrowserChrome({
        deckKey: 'deck',
        pane: { paneId: 'p', paneType: 'browser', label: 'Browser', createdAt: 0 },
        owner: { kind: 'issue', issueId: 'PAN-1' },
        tabId: 'tab-1',
        snapshot: browserTestSnapshot(),
        control: null,
        streamRef,
        onError: () => undefined,
      }),
    )
    expect(result.current.value.ui.downloadsOpen).toBe(false)
    act(() => result.current.handleOutput({ type: 'downloads', items: [item()] }))
    expect(result.current.value.ui.downloadsOpen).toBe(true)
    act(() => result.current.value.actions.toggleDownloads())
    act(() => result.current.handleOutput({ type: 'downloads', items: [item({ state: 'completed', sizeBytes: 1 })] }))
    expect(result.current.value.ui.downloadsOpen).toBe(false)
  })
})
