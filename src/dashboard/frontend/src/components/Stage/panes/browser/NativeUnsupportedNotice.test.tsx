import { BROWSER_NATIVE_UNSUPPORTED_COPY } from '@overdeck/contracts'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startTabRecording } from './BrowserCaptureToast'
import { isNativeUnsupportedMessage, NativeUnsupportedNotice, RenderFallbackNotice, useNativeNoticeStore } from './NativeUnsupportedNotice'

// PAN-6050 WI-24 (D-8): a feature a native tab cannot run offers Stream this tab.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}))

const toast = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))

let calls: Array<{ url: string; method: string; body: unknown }>
beforeEach(() => {
  calls = []
  useNativeNoticeStore.setState({ byTab: {} })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (url.endsWith('/recording')) return new Response(JSON.stringify({ error: 'browser_native_unsupported', message: BROWSER_NATIVE_UNSUPPORTED_COPY.recordingNeedsEngine }), { status: 409 })
      return new Response(JSON.stringify({ tabId: 't1', render: 'server' }), { status: 201 })
    }),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  toast.mockReset()
})

describe('NativeUnsupportedNotice', () => {
  it('posts the render route with render server for Stream this tab (ac4)', async () => {
    useNativeNoticeStore.getState().show('t1', BROWSER_NATIVE_UNSUPPORTED_COPY.clipboard)
    render(<NativeUnsupportedNotice tabId="t1" />)
    expect(screen.getByRole('alert').textContent).toContain(BROWSER_NATIVE_UNSUPPORTED_COPY.clipboard)
    fireEvent.click(screen.getByRole('button', { name: 'Stream this tab' }))
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/browser/tabs/t1/render', method: 'POST', body: { render: 'server' } }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('shows the D-8 sentence instead of a toast when a native tab cannot record (ac2)', async () => {
    render(<NativeUnsupportedNotice tabId="t1" />)
    act(() => startTabRecording({ tabId: 't1', owner: { kind: 'issue', issueId: 'PAN-1' }, deckKey: 'deck' } as never))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(BROWSER_NATIVE_UNSUPPORTED_COPY.recordingNeedsEngine))
    expect(toast).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Stream this tab' })).toBeTruthy()
  })

  it('recognizes only the native-unsupported sentences', () => {
    expect(isNativeUnsupportedMessage(BROWSER_NATIVE_UNSUPPORTED_COPY.devtools)).toBe(true)
    expect(isNativeUnsupportedMessage('Recording failed.')).toBe(false)
  })
})

describe('RenderFallbackNotice (PAN-6050 WI-27)', () => {
  it('shows the fallback notice until Dismiss (ac3)', () => {
    render(<RenderFallbackNotice notice={BROWSER_NATIVE_UNSUPPORTED_COPY.attachTimeout} />)
    expect(screen.getByRole('status').textContent).toContain('Opened as a streamed tab: the desktop app did not respond.')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows nothing without a notice', () => {
    render(<RenderFallbackNotice notice={undefined} />)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
