import { fireEvent, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../../test-utils/browserChrome'
import { BrowserChromeContext, type BrowserDevToolsUi } from '../browserChromeContext'
import { BROWSER_DEVTOOLS_DOCK_STORAGE_KEY, DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT, writeDevToolsDockLayout } from './browserDevToolsDockLayout'
import { BrowserDevToolsDock, DEVTOOLS_FRAME_SANDBOX, DEVTOOLS_NEEDS_CHROMIUM, devToolsFrameUrl } from './BrowserDevToolsDock'

// PAN-6049 WI-8: the docked DevTools of a browser pane.

vi.mock('../../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))

const OPENED = {
  revision: 'abc1234',
  frontendPath: '/api/browser/devtools/abc1234/devtools_app.html',
  socketPath: '/ws/browser-devtools?tabId=tab-1',
}

let fetchMock: ReturnType<typeof vi.fn>

const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const setBrands = (brands: ReadonlyArray<{ brand: string; version: string }> | null) =>
  Object.defineProperty(navigator, 'userAgentData', { value: brands === null ? undefined : { brands }, configurable: true })

/** The dock with live open/closed and layout state, as the pane's chrome keeps it. */
function Harness({ inspect = false }: { readonly inspect?: boolean }) {
  const [devtools, setDevtools] = useState<BrowserDevToolsUi>({
    tabIds: new Set(['tab-1']),
    inspectTabId: inspect ? 'tab-1' : null,
    nonce: 0,
    layout: DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT,
  })
  const chrome = fakeBrowserChrome({ ui: { devtools } })
  chrome.actions.setDevToolsDock.mockImplementation((layout, options) =>
    setDevtools((current) => ({ ...current, layout: options?.persist === false ? layout : writeDevToolsDockLayout(layout) })),
  )
  chrome.actions.closeDevTools.mockImplementation(() => setDevtools((current) => ({ ...current, tabIds: new Set() })))
  return (
    <BrowserChromeContext.Provider value={chrome}>
      <BrowserDevToolsDock />
    </BrowserChromeContext.Provider>
  )
}

beforeEach(() => {
  // The frame's src is asserted, never loaded.
  const happyDom = (window as unknown as { happyDOM?: { settings: Record<string, boolean> } }).happyDOM
  if (happyDom) happyDom.settings.disableIframePageLoading = true
  setBrands([{ brand: 'Chromium', version: '153' }])
  fetchMock = vi.fn(async () => respond(200, OPENED))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  setBrands(null)
  window.localStorage.removeItem(BROWSER_DEVTOOLS_DOCK_STORAGE_KEY)
})

const frame = () => document.querySelector('iframe')

describe('BrowserDevToolsDock', () => {
  it('opens DevTools in a sandboxed same-origin frame whose ws= carries the relay socket', async () => {
    renderWithBrowserChrome(<Harness />)
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(fetchMock).toHaveBeenCalledWith('/api/browser/tabs/tab-1/devtools', expect.objectContaining({ method: 'POST', credentials: 'include' }))
    expect(frame()!.getAttribute('sandbox')).toBe(DEVTOOLS_FRAME_SANDBOX)
    expect(DEVTOOLS_FRAME_SANDBOX).toBe('allow-scripts allow-same-origin allow-popups allow-modals allow-downloads')
    const src = frame()!.getAttribute('src')!
    expect(src.startsWith(`${OPENED.frontendPath}?ws=`) || src.startsWith(`${OPENED.frontendPath}?wss=`)).toBe(true)
    expect(src).toContain(encodeURIComponent(`${window.location.host}${OPENED.socketPath}`))
    expect(src).not.toContain('panel=elements')
  })

  it('opens on Elements when Inspect opened it', async () => {
    renderWithBrowserChrome(<Harness inspect />)
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(frame()!.getAttribute('src')).toContain('&panel=elements')
  })

  it('docks to the right and stores the side', async () => {
    renderWithBrowserChrome(<Harness />)
    expect(screen.getByRole('region', { name: 'DevTools' }).getAttribute('data-browser-devtools-dock')).toBe('bottom')
    fireEvent.click(screen.getByRole('button', { name: 'Dock to right' }))
    expect(screen.getByRole('region', { name: 'DevTools' }).getAttribute('data-browser-devtools-dock')).toBe('right')
    expect(JSON.parse(window.localStorage.getItem(BROWSER_DEVTOOLS_DOCK_STORAGE_KEY) ?? 'null')).toMatchObject({ side: 'right' })
    expect(screen.getByRole('button', { name: 'Dock to bottom' })).toBeTruthy()
  })

  it('closes', async () => {
    renderWithBrowserChrome(<Harness />)
    await waitFor(() => expect(frame()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Close DevTools' }))
    expect(frame()).toBeNull()
    expect(screen.queryByRole('region', { name: 'DevTools' })).toBeNull()
  })

  it('shows the engine-without-DevTools message for a 503 and no frame', async () => {
    fetchMock.mockResolvedValueOnce(respond(503, { error: 'devtools_frontend_unavailable', message: 'x', fixCommand: 'pan browser setup' }))
    renderWithBrowserChrome(<Harness />)
    expect(
      await screen.findByText(
        "This browser engine has no built-in DevTools. Run `pan browser setup` to use Overdeck's Chromium, or point `browser.executable` at a full Chromium.",
      ),
    ).toBeTruthy()
    expect(frame()).toBeNull()
  })

  it('shows the engine message and its fix command for an engine that cannot start', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(503, { error: 'browser_unavailable', message: 'Chromium is not installed.', fixCommand: 'pan browser setup' }),
    )
    renderWithBrowserChrome(<Harness />)
    expect(await screen.findByText('Chromium is not installed.')).toBeTruthy()
    expect(screen.getByText('pan browser setup')).toBeTruthy()
  })

  it('asks for a Chromium-based browser and sends no request elsewhere', () => {
    setBrands(null)
    renderWithBrowserChrome(<Harness />)
    expect(screen.getByText(DEVTOOLS_NEEDS_CHROMIUM)).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reconnects with a new POST and a new frame', async () => {
    renderWithBrowserChrome(<Harness />)
    await waitFor(() => expect(frame()).not.toBeNull())
    const first = frame()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(frame()).not.toBe(first)
  })

  it('renders nothing when the shown tab has no DevTools open', () => {
    renderWithBrowserChrome(<BrowserDevToolsDock />, fakeBrowserChrome())
    expect(screen.queryByRole('region', { name: 'DevTools' })).toBeNull()
  })
})

describe('devToolsFrameUrl', () => {
  it('uses wss on https and encodes the socket path', () => {
    expect(devToolsFrameUrl(OPENED, { protocol: 'https:', host: 'dash.test' }, false)).toBe(
      `${OPENED.frontendPath}?wss=dash.test%2Fws%2Fbrowser-devtools%3FtabId%3Dtab-1`,
    )
    expect(devToolsFrameUrl(OPENED, { protocol: 'http:', host: 'h:1' }, true)).toBe(
      `${OPENED.frontendPath}?ws=h%3A1%2Fws%2Fbrowser-devtools%3FtabId%3Dtab-1&panel=elements`,
    )
  })
})
