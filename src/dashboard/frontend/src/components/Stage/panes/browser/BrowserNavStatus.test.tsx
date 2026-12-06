import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserNavStatus, RETRY_ATTEMPTS, RETRY_MS, STALL_MS } from './BrowserNavStatus'

// PAN-6039 (WI-23, FR-5): link bubble, stall line and dev-server retry.

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('BrowserNavStatus', () => {
  it('shows the hovered link and hides it when the pointer leaves', () => {
    const { unmount } = renderWithBrowserChrome(<BrowserNavStatus />, fakeBrowserChrome({ linkHover: 'https://a.test/x' }))
    expect(screen.getByRole('status', { name: 'Link address' }).textContent).toBe('https://a.test/x')
    unmount()
    renderWithBrowserChrome(<BrowserNavStatus />, fakeBrowserChrome({ linkHover: null }))
    expect(screen.queryByRole('status', { name: 'Link address' })).toBeNull()
  })

  it('offers Stop after 30 s of loading', async () => {
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ navStatus: { _tag: 'Loading', url: 'https://slow.test/', title: '' } }) })
    renderWithBrowserChrome(<BrowserNavStatus />, chrome)
    await act(() => vi.advanceTimersByTimeAsync(STALL_MS - 1))
    expect(screen.queryByText('Still loading…')).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByText('Still loading…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(chrome.actions.stop).toHaveBeenCalled()
  })

  it('reloads a refused loopback page every 2 s, at most 15 times', async () => {
    const chrome = fakeBrowserChrome({
      snapshot: browserTestSnapshot({
        navStatus: { _tag: 'LoadFailed', url: 'http://localhost:8080/', title: '', code: -102, description: 'ERR_CONNECTION_REFUSED' },
      }),
    })
    renderWithBrowserChrome(<BrowserNavStatus />, chrome)
    await act(() => vi.advanceTimersByTimeAsync(RETRY_MS))
    expect(chrome.actions.reload).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Waiting for localhost:8080 to start (1/15)')).toBeTruthy()
    // One step per retry, so React arms the next timer between them.
    for (let step = 0; step < 40; step++) await act(() => vi.advanceTimersByTimeAsync(RETRY_MS))
    expect(chrome.actions.reload).toHaveBeenCalledTimes(RETRY_ATTEMPTS)
    expect(screen.getByText('Waiting for localhost:8080 to start (15/15)')).toBeTruthy()
  })

  it('does not wait on a refused public host', async () => {
    const chrome = fakeBrowserChrome({
      snapshot: browserTestSnapshot({
        navStatus: { _tag: 'LoadFailed', url: 'https://example.com/', title: '', code: -102, description: 'ERR_CONNECTION_REFUSED' },
      }),
    })
    renderWithBrowserChrome(<BrowserNavStatus />, chrome)
    await act(() => vi.advanceTimersByTimeAsync(RETRY_MS * 3))
    expect(chrome.actions.reload).not.toHaveBeenCalled()
  })
})
