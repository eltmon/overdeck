import { BROWSER_NATIVE_UNSUPPORTED_COPY } from '@overdeck/contracts'
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserMenu } from './BrowserMenu'
import { DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT } from './devtools/browserDevToolsDockLayout'
import { BrowserReloadMenu } from './BrowserReloadMenu'

// PAN-6039 (WI-22, FR-10, FR-5): the ⋯ menu and the reload menu.

const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Browser menu' }))

describe('BrowserMenu', () => {
  it('lists every pane action in order', () => {
    renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome())
    openMenu()
    const menu = screen.getByRole('menu', { name: 'Browser menu' })
    const labels = [...menu.querySelectorAll('[role="menuitem"], [role="group"]')]
      .filter((node) => !node.closest('[role="group"]') || node.getAttribute('role') === 'group')
      .map((node) => node.getAttribute('aria-label') ?? node.textContent)
    expect(labels).toEqual([
      'Find on page',
      'History',
      'Open tabs…',
      'Zoom',
      'Appearance',
      'Viewport size…',
      'Downloads',
      'Take screenshot',
      'Record tab',
      'Mute tab',
      'Picture in picture',
      'Float over the Stage',
      'Dictate into page',
      'Hard reload',
      'Open in system browser',
      'Open DevTools',
      'Browser settings…',
    ])
  })

  it('offers Stop recording while the tab records (PAN-6052)', () => {
    const startedAt = new Date().toISOString()
    renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome({ recording: { startedAt, endsAt: startedAt, by: 'user', frameRate: 30, showInput: true } }))
    openMenu()
    expect(screen.getByRole('menuitem', { name: 'Stop recording' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Record tab' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Take screenshot' })).toBeInTheDocument()
  })

  it('offers Share as artifact… only on a shareable document page (PAN-6052)', () => {
    const { unmount } = renderWithBrowserChrome(
      <BrowserMenu />,
      fakeBrowserChrome({ documentPage: { address: 'file:///p/site/index.html', name: 'index.html', shareable: true } }),
    )
    openMenu()
    expect(screen.getByRole('menuitem', { name: 'Share as artifact…' })).toBeInTheDocument()
    unmount()
    renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome({ documentPage: { address: 'file:///p/a.pdf', name: 'a.pdf', shareable: false } }))
    openMenu()
    expect(screen.queryByRole('menuitem', { name: 'Share as artifact…' })).toBeNull()
  })

  it('runs one action per item', () => {
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ zoomPercent: 125, appearance: 'dark' }) })
    renderWithBrowserChrome(<BrowserMenu />, chrome)
    const pick = (name: string) => {
      openMenu()
      fireEvent.click(screen.getByRole('menuitem', { name }))
    }
    pick('Find on page')
    expect(chrome.actions.openPanel).toHaveBeenLastCalledWith('find')
    pick('History')
    expect(chrome.actions.openPanel).toHaveBeenLastCalledWith('history')
    pick('Open tabs…')
    expect(chrome.actions.openPanel).toHaveBeenLastCalledWith('openTabs')
    pick('Viewport size…')
    expect(chrome.actions.openPanel).toHaveBeenLastCalledWith('device')
    pick('Downloads')
    expect(chrome.actions.toggleDownloads).toHaveBeenCalled()
    pick('Mute tab')
    expect(chrome.actions.setMuted).toHaveBeenCalledWith('tab-1', true)
    pick('Picture in picture')
    expect(chrome.actions.pictureInPicture).toHaveBeenCalled()
    pick('Float over the Stage')
    expect(chrome.actions.floatTab).toHaveBeenCalled()
    pick('Dictate into page')
    expect(chrome.actions.toggleDictation).toHaveBeenCalled()
    pick('Hard reload')
    expect(chrome.actions.reload).toHaveBeenCalledWith(true)
    pick('Open in system browser')
    expect(chrome.actions.openInSystemBrowser).toHaveBeenCalled()
    pick('Browser settings…')
    expect(chrome.actions.openBrowserSettings).toHaveBeenCalled()
    openMenu()
    expect(screen.getByText('125%')).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Zoom in' }))
    expect(chrome.actions.zoom).toHaveBeenCalledWith('in')
    expect(screen.getByRole('menuitemradio', { name: 'Dark' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Light' }))
    expect(chrome.actions.setAppearance).toHaveBeenCalledWith('light')
  })

  it('toggles DevTools for the shown tab and closes the menu (PAN-6049)', () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserMenu />, chrome)
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open DevTools' }))
    expect(chrome.actions.toggleDevTools).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menuitem', { name: 'Open DevTools' })).toBeNull()
  })

  it("reads Close DevTools while the shown tab's DevTools are open (PAN-6049)", () => {
    const chrome = fakeBrowserChrome({
      ui: { devtools: { tabIds: new Set(['tab-1']), inspectTabId: null, nonce: 0, layout: DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT } },
    })
    renderWithBrowserChrome(<BrowserMenu />, chrome)
    openMenu()
    expect(screen.getByRole('menuitem', { name: 'Close DevTools' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Open DevTools' })).toBeNull()
  })
})

describe('BrowserReloadMenu', () => {
  it('offers Hard reload on right-click', () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(
      <BrowserReloadMenu>
        <button type="button">Reload page</button>
      </BrowserReloadMenu>,
      chrome,
    )
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Reload page' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hard reload' }))
    expect(chrome.actions.reload).toHaveBeenCalledWith(true)
  })
})

describe('render mode items (PAN-6050 WI-27)', () => {
  afterEach(() => vi.unstubAllGlobals())
  const inDesktopApp = () => vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, browser: {}, onMenuAction: () => () => undefined })

  it('offers Stream this tab on a native tab and Render natively on a streamed one (ac1)', () => {
    inDesktopApp()
    const chrome = fakeBrowserChrome({ snapshot: { ...browserTestSnapshot(), render: 'desktop' } })
    const { unmount } = renderWithBrowserChrome(<BrowserMenu />, chrome)
    openMenu()
    expect(screen.queryByRole('menuitem', { name: 'Render natively' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stream this tab' }))
    expect(chrome.actions.renderAs).toHaveBeenCalledWith('server')
    unmount()

    renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome())
    openMenu()
    expect(screen.queryByRole('menuitem', { name: 'Stream this tab' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Render natively' })).toBeTruthy()
  })

  it('disables Render natively when the desktop app is not attached (ac2)', async () => {
    inDesktopApp()
    const chrome = fakeBrowserChrome()
    chrome.actions.renderAs.mockResolvedValueOnce('unavailable')
    renderWithBrowserChrome(<BrowserMenu />, chrome)
    openMenu()
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Render natively' })))
    expect(chrome.actions.renderAs).toHaveBeenCalledWith('desktop')
    const item = screen.getByRole('menuitem', { name: /Render natively/ })
    expect(item.hasAttribute('disabled') || item.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(item.textContent).toContain(BROWSER_NATIVE_UNSUPPORTED_COPY.desktopUnavailable)
  })

  it('shows neither item outside the desktop app (ac4)', () => {
    renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome({ snapshot: { ...browserTestSnapshot(), render: 'desktop' } }))
    openMenu()
    expect(screen.queryByRole('menuitem', { name: 'Stream this tab' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /Render natively/ })).toBeNull()
  })
})

describe('Open on this computer (PAN-6050 WI-18)', () => {
  afterEach(() => vi.unstubAllGlobals())
  const localhost = (url: string) => ({ ...browserTestSnapshot(), navStatus: { _tag: 'Success' as const, url, title: 'Dev' } })
  const remoteDesktop = (open = vi.fn()) => {
    vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, previewTunnel: { available: true, open }, onMenuAction: () => () => undefined })
    return open
  }

  it('is absent in local mode and on a non-loopback page, present in remote mode on localhost (ac4)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ desktop: { previewTunnelReason: null } }), { status: 200 })))
    vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, previewTunnel: { available: false, open: vi.fn() }, onMenuAction: () => () => undefined })
    const first = renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome({ snapshot: localhost('http://localhost:5173/') }))
    openMenu()
    expect(screen.queryByRole('menuitem', { name: /Open on this computer/ })).toBeNull()
    first.unmount()

    const open = remoteDesktop()
    const second = renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome({ snapshot: localhost('https://example.com/') }))
    openMenu()
    expect(screen.queryByRole('menuitem', { name: /Open on this computer/ })).toBeNull()
    second.unmount()

    renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome({ snapshot: localhost('http://localhost:5173/') }))
    openMenu()
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Open on this computer' })))
    expect(open).toHaveBeenCalledWith(browserTestSnapshot().tabId, 'http://localhost:5173/')
  })

  it("is disabled with the server's sentence while the tunnel is off", async () => {
    remoteDesktop()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ desktop: { previewTunnelReason: 'ACME turned off the preview tunnel on this machine.' } }), { status: 200 })))
    renderWithBrowserChrome(<BrowserMenu />, fakeBrowserChrome({ snapshot: localhost('http://127.0.0.1:3000/') }))
    openMenu()
    const item = await screen.findByRole('menuitem', { name: /ACME turned off the preview tunnel/ })
    expect(item.hasAttribute('disabled') || item.getAttribute('aria-disabled') === 'true').toBe(true)
  })
})
