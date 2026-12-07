import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { toastFn } = vi.hoisted(() => ({ toastFn: Object.assign(vi.fn(), { custom: vi.fn(), dismiss: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: toastFn }))
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf-test' })),
}))

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserCaptureButton, recordingElapsed } from './BrowserCaptureButton'

// PAN-6052 (P16) WI-A8: the capture button (D-15). fetch is stubbed.

interface Call {
  readonly url: string
  readonly method: string
  readonly body: unknown
}

let calls: Call[]

beforeEach(() => {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null })
      const body = url.endsWith('/screenshot')
        ? { name: 'browser-screenshot-shop-test-20261206T101500Z-0a1b2c3d.png', kind: 'screenshot', path: '/x', mimeType: 'image/png', sizeBytes: 3, createdAt: '', pageUrl: null }
        : { startedAt: '', endsAt: '', frameRate: 30, showInput: true }
      return new Response(JSON.stringify(body), { status: 201 })
    }),
  )
  toastFn.mockClear()
  toastFn.custom.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('BrowserCaptureButton', () => {
  it('takes a screenshot on click and shows its toast', async () => {
    renderWithBrowserChrome(<BrowserCaptureButton />, fakeBrowserChrome())
    const button = screen.getByRole('button', { name: 'Capture screenshot' })
    expect(button).toHaveAttribute('title', 'Screenshot · Shift-click to record')
    fireEvent.click(button)
    await waitFor(() => expect(calls).toEqual([{ url: '/api/browser/tabs/tab-1/screenshot', method: 'POST', body: {} }]))
    await waitFor(() => expect(toastFn.custom).toHaveBeenCalledTimes(1))
  })

  it('starts a recording on Shift-click with the viewer key style', async () => {
    renderWithBrowserChrome(<BrowserCaptureButton />, fakeBrowserChrome())
    fireEvent.click(screen.getByRole('button', { name: 'Capture screenshot' }), { shiftKey: true })
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({ url: '/api/browser/tabs/tab-1/recording', method: 'POST', body: { action: 'start' } })
    expect(['mac', 'pc']).toContain((calls[0]?.body as { keyStyle: string }).keyStyle)
  })

  it('shows Stop recording with the elapsed time while the tab records', async () => {
    const startedAt = new Date(Date.now() - 12_000).toISOString()
    renderWithBrowserChrome(
      <BrowserCaptureButton />,
      fakeBrowserChrome({ recording: { startedAt, endsAt: startedAt, by: 'user', frameRate: 30, showInput: true } }),
    )
    expect(screen.queryByRole('button', { name: 'Capture screenshot' })).toBeNull()
    const stop = screen.getByRole('button', { name: 'Stop recording' })
    expect(stop).toHaveTextContent('0:12')
    fireEvent.click(stop)
    await waitFor(() => expect(calls[0]).toMatchObject({ url: '/api/browser/tabs/tab-1/recording', body: { action: 'stop' } }))
  })

  it("shows an agent's recording without a Stop button", () => {
    const startedAt = new Date(Date.now() - 5_000).toISOString()
    renderWithBrowserChrome(<BrowserCaptureButton />, fakeBrowserChrome({ recording: { startedAt, endsAt: startedAt, by: 'agent', frameRate: 30, showInput: false } }))
    expect(screen.queryByRole('button', { name: 'Stop recording' })).toBeNull()
    expect(screen.getByRole('status', { name: 'An agent is recording this tab' })).toHaveTextContent('0:05')
  })

  it('formats the elapsed time as m:ss', () => {
    const start = '2026-12-06T10:00:00.000Z'
    expect(recordingElapsed(start, Date.parse(start) + 75_000)).toBe('1:15')
    expect(recordingElapsed(start, Date.parse(start) - 5_000)).toBe('0:00')
  })
})
