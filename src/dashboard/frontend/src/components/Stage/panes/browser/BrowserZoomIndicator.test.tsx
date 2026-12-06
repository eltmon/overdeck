import { act, render, renderHook, screen } from '@testing-library/react'
import type { RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserChromeContext } from './browserChromeContext'
import type { BrowserStreamHandle } from './BrowserStreamView'
import { BrowserZoomIndicator, ZOOM_FLASH_MS } from './BrowserZoomIndicator'
import { useBrowserChrome } from './useBrowserChrome'
import { useBrowserZoomInput } from './useBrowserZoomInput'

// PAN-6039 (WI-24, FR-7): zoom input, zoom shortcuts and the zoom indicator.

vi.mock('../../../Settings/browser/browserSettingsApi', () => ({ useBrowserSettings: () => ({ data: undefined }) }))

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('useBrowserZoomInput', () => {
  it('steps the zoom once per 100 px of Ctrl+wheel and keeps the wheel from the page', () => {
    const chrome = fakeBrowserChrome()
    const { result } = renderHook(() => useBrowserZoomInput(chrome))
    expect(result.current.onCtrlWheel(-60)).toBe(true)
    expect(chrome.actions.zoom).not.toHaveBeenCalled()
    expect(result.current.onCtrlWheel(-40)).toBe(true)
    expect(chrome.actions.zoom).toHaveBeenCalledTimes(1)
    expect(chrome.actions.zoom).toHaveBeenLastCalledWith('in')
    result.current.onCtrlWheel(250)
    expect(chrome.actions.zoom.mock.calls.map(([step]) => step)).toEqual(['in', 'out', 'out'])
  })
})

describe('zoom shortcuts', () => {
  it('sends a zoom reset for a zoomReset shortcut output', () => {
    const send = vi.fn(() => true)
    const streamRef = { current: { send, canvas: () => null, pageBoxToLocal: () => null } } as RefObject<BrowserStreamHandle | null>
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
    act(() => result.current.handleOutput({ type: 'shortcut', action: 'zoomReset' }))
    expect(send).toHaveBeenCalledWith({ type: 'adjust', zoom: 'reset' })
  })
})

describe('BrowserZoomIndicator', () => {
  it('flashes the new zoom for 1.5 s and keeps the corner chip while not at 100 %', async () => {
    const at = (zoomPercent: number) => fakeBrowserChrome({ snapshot: browserTestSnapshot({ zoomPercent }) })
    const { rerender } = render(
      <BrowserChromeContext.Provider value={at(100)}>
        <BrowserZoomIndicator />
      </BrowserChromeContext.Provider>,
    )
    expect(screen.queryByRole('status', { name: 'Zoom' })).toBeNull()
    rerender(
      <BrowserChromeContext.Provider value={at(125)}>
        <BrowserZoomIndicator />
      </BrowserChromeContext.Provider>,
    )
    expect(screen.getByRole('status', { name: 'Zoom' }).textContent).toBe('125%')
    await act(() => vi.advanceTimersByTimeAsync(ZOOM_FLASH_MS))
    expect(screen.queryByRole('status', { name: 'Zoom' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Zoom 125%, reset' })).toBeTruthy()
  })
})
