import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserFindBar, FIND_DEBOUNCE_MS } from './BrowserFindBar'

// PAN-6039 (WI-26, FR-6): the find bar.

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const finds = (send: ReturnType<typeof fakeBrowserChrome>['send']) => send.mock.calls.map(([input]) => input).filter((input) => input.type === 'find')

describe('BrowserFindBar', () => {
  it('shows the match position for the typed text', () => {
    renderWithBrowserChrome(<BrowserFindBar />, fakeBrowserChrome({ findResult: { text: 'needle', activeIndex: 1, total: 5, capped: false } }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Find on page' }), { target: { value: 'needle' } })
    expect(screen.getByText('2 of 5')).toBeTruthy()
  })

  it('searches once 150 ms after typing stops, then moves with Enter and Shift+Enter', async () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserFindBar />, chrome)
    const input = screen.getByRole('textbox', { name: 'Find on page' })
    fireEvent.change(input, { target: { value: 'nee' } })
    fireEvent.change(input, { target: { value: 'needle' } })
    await act(() => vi.advanceTimersByTimeAsync(FIND_DEBOUNCE_MS))
    expect(finds(chrome.send)).toEqual([{ type: 'find', text: 'needle', forward: true, findNext: false }])
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(finds(chrome.send).slice(1)).toEqual([
      { type: 'find', text: 'needle', forward: true, findNext: true },
      { type: 'find', text: 'needle', forward: false, findNext: true },
    ])
  })

  it('stops the search and closes on Escape', () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserFindBar />, chrome)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Find on page' }), { key: 'Escape' })
    expect(chrome.send).toHaveBeenCalledWith({ type: 'findStop' })
    expect(chrome.actions.openPanel).toHaveBeenCalledWith(null)
  })

  it('asks a viewer that does not control the tab to take control', () => {
    renderWithBrowserChrome(<BrowserFindBar />, fakeBrowserChrome({ canOperate: false }))
    expect(screen.getByText('Take control to search this page')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Find on page' })).toBeNull()
  })

  it('shows 1000+ when the matches are capped', () => {
    renderWithBrowserChrome(<BrowserFindBar />, fakeBrowserChrome({ findResult: { text: 'a', activeIndex: 0, total: 1000, capped: true } }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Find on page' }), { target: { value: 'a' } })
    expect(screen.getByText('1 of 1000+')).toBeTruthy()
  })
})
