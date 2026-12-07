import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DesktopWebviewHost, guestStyle } from './DesktopWebviewHost'
import { useNativeSlotStore } from './nativeSlotStore'

// PAN-6050 WI-9: the webview host layer mounts, places and reports native tabs' guests.

type Listener<T> = (value: T) => void

function fakeBridge() {
  const listeners = {
    create: [] as Listener<OverdeckDesktopBrowserTab>[],
    close: [] as Listener<string>[],
    size: [] as Listener<{ tabId: string; size: { width: number; height: number } | null }>[],
  }
  const on = <T,>(list: Listener<T>[]) => (listener: Listener<T>) => {
    list.push(listener)
    return () => list.splice(list.indexOf(listener), 1)
  }
  const browser: OverdeckDesktopBrowserBridge = {
    onCreateTab: on(listeners.create),
    onCloseTab: on(listeners.close),
    onPointer: () => () => {},
    onViewerSize: on(listeners.size),
    onPainting: () => () => {},
    reportHostReady: vi.fn(),
    registerGuest: vi.fn(),
    reportShown: vi.fn(),
  }
  return {
    browser,
    create: (tab: OverdeckDesktopBrowserTab) => act(() => listeners.create.forEach((listener) => listener(tab))),
    close: (tabId: string) => act(() => listeners.close.forEach((listener) => listener(tabId))),
    size: (tabId: string, size: { width: number; height: number } | null) =>
      act(() => listeners.size.forEach((listener) => listener({ tabId, size }))),
  }
}

const TAB: OverdeckDesktopBrowserTab = {
  tabId: 'tab-1',
  url: 'about:blank',
  partition: 'persist:overdeck-browser-0123456789abcdef0123',
  zoomFactor: 1,
  colorScheme: 'system',
  audioMuted: false,
}

let bridge: ReturnType<typeof fakeBridge>

beforeEach(() => {
  bridge = fakeBridge()
  vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, browser: bridge.browser })
  useNativeSlotStore.setState({ slots: {} })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const webviews = (container: HTMLElement) => [...container.querySelectorAll('webview')] as HTMLElement[]

describe('DesktopWebviewHost', () => {
  it('reports itself ready once on mount and not ready on unmount (ac4)', () => {
    const { unmount } = render(<DesktopWebviewHost />)
    expect(bridge.browser.reportHostReady).toHaveBeenCalledTimes(1)
    expect(bridge.browser.reportHostReady).toHaveBeenCalledWith(true)
    unmount()
    expect(bridge.browser.reportHostReady).toHaveBeenLastCalledWith(false)
  })

  it('mounts one webview with the minted partition per createTab and removes it on closeTab (ac1)', () => {
    const { container } = render(<DesktopWebviewHost />)
    bridge.create(TAB)
    bridge.create(TAB) // the desktop re-announces a pending tab
    expect(webviews(container)).toHaveLength(1)
    const [webview] = webviews(container)
    expect(webview!.getAttribute('partition')).toBe(TAB.partition)
    expect(webview!.getAttribute('webpreferences')).toBe('contextIsolation=true,sandbox=true,nodeIntegration=false')
    expect(webview!.getAttribute('data-native-tab')).toBe('tab-1')
    bridge.close('tab-1')
    expect(webviews(container)).toHaveLength(0)
  })

  it('registers the guest with desktop main once the webview attaches', () => {
    const { container } = render(<DesktopWebviewHost />)
    bridge.create(TAB)
    const webview = webviews(container)[0] as HTMLElement & { getWebContentsId: () => number }
    webview.getWebContentsId = () => 42
    act(() => void webview.dispatchEvent(new Event('did-attach')))
    expect(bridge.browser.registerGuest).toHaveBeenCalledWith('tab-1', 42)
  })

  it('places the guest over its slot and parks it at 1280x800 without one (ac2)', () => {
    const { container } = render(<DesktopWebviewHost />)
    bridge.create(TAB)
    const style = () => webviews(container)[0]!.style
    // WI-28: parked inside the window (Chromium stops painting a guest outside it), invisible.
    expect([style().left, style().top, style().width, style().height]).toEqual(['0px', '0px', '1280px', '800px'])
    expect([style().opacity, style().pointerEvents, style().zIndex]).toEqual(['0', 'none', '-1'])
    expect(bridge.browser.reportShown).toHaveBeenLastCalledWith('tab-1', false)

    act(() => useNativeSlotStore.getState().setSlot('tab-1', { left: 40, top: 90, width: 600, height: 400 }))
    expect([style().left, style().top, style().width, style().height]).toEqual(['40px', '90px', '600px', '400px'])
    expect([style().opacity, style().pointerEvents]).toEqual(['', ''])
    expect(bridge.browser.reportShown).toHaveBeenLastCalledWith('tab-1', true)

    act(() => useNativeSlotStore.getState().setSlot('tab-1', { left: 50, top: 90, width: 640, height: 400 }))
    expect([style().left, style().width]).toEqual(['50px', '640px'])
  })

  it('sizes a parked guest to the size a streamed viewer asked for', () => {
    expect(guestStyle(null, { width: 390, height: 844 })).toMatchObject({ left: 0, width: 390, height: 844, opacity: 0 })
    const { container } = render(<DesktopWebviewHost />)
    bridge.create(TAB)
    bridge.size('tab-1', { width: 390, height: 844 })
    expect(webviews(container)[0]!.style.width).toBe('390px')
  })

  it('renders nothing outside the desktop app', () => {
    vi.stubGlobal('overdeckBridge', undefined)
    const { container } = render(<DesktopWebviewHost />)
    expect(container.innerHTML).toBe('')
  })
})
