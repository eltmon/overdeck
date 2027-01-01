import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}))

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../../../test-utils/browserChrome'
import { BrowserExtensionPopup } from '../BrowserExtensionPopup'
import { BrowserExtensionSidePanel } from '../BrowserExtensionSidePanel'

// PAN-6048 WI-22: the popup panel and the side-panel dock (§6, D-14, D-15).

const ID = 'cjpalhdlnbpafiamejdnhcphjbkeiagm'

class FakeSocket {
  static readonly OPEN = 1
  static last: FakeSocket | null = null
  readonly sent: unknown[] = []
  readyState = 1
  binaryType = 'blob'
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  constructor(readonly url: string) {
    FakeSocket.last = this
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.readyState = 3
  }
  open() {
    for (const listener of this.listeners.get('open') ?? []) listener({})
  }
  receive(data: unknown) {
    for (const listener of this.listeners.get('message') ?? []) listener({ data })
  }
}

const popup = { surfaceId: 's-1', kind: 'popup' as const, extensionId: ID, name: 'Blocker', anchorExtensionId: null, width: 25, height: 25 }
const sidePanel = { surfaceId: 's-2', kind: 'sidePanel' as const, extensionId: ID, name: 'Notes', anchorExtensionId: null, width: 360, height: 500 }

beforeEach(() => {
  FakeSocket.last = null
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const socket = async () => {
  await waitFor(() => expect(FakeSocket.last).not.toBeNull())
  return FakeSocket.last!
}

describe('BrowserExtensionPopup', () => {
  it('opens the surface socket and takes the size the surface reports', async () => {
    renderWithBrowserChrome(<BrowserExtensionPopup tabId="tab-1" surface={popup} />)
    const ws = await socket()
    expect(ws.url).toContain('/ws/browser-extension?tabId=tab-1&surfaceId=s-1')
    act(() => ws.receive(JSON.stringify({ type: 'size', width: 200, height: 120 })))
    const panel = screen.getByRole('dialog', { name: 'Blocker' })
    expect(panel.style.width).toBe('200px')
    expect(panel.style.height).toBe('120px')
  })

  it('acks each frame', async () => {
    renderWithBrowserChrome(<BrowserExtensionPopup tabId="tab-1" surface={popup} />)
    const ws = await socket()
    act(() => ws.receive(new ArrayBuffer(4)))
    expect(ws.sent).toContainEqual({ type: 'ack' })
  })

  it('sends close on Escape and on a press outside the panel', async () => {
    renderWithBrowserChrome(<BrowserExtensionPopup tabId="tab-1" surface={popup} />)
    const ws = await socket()
    fireEvent.keyDown(screen.getByLabelText('Blocker popup'), { key: 'Escape' })
    expect(ws.sent).toEqual([{ type: 'close' }])
    fireEvent.pointerDown(document.body)
    expect(ws.sent).toEqual([{ type: 'close' }, { type: 'close' }])
  })

  it('forwards a click inside the panel as mouse input, not close', async () => {
    renderWithBrowserChrome(<BrowserExtensionPopup tabId="tab-1" surface={popup} />)
    const ws = await socket()
    fireEvent.pointerDown(screen.getByLabelText('Blocker popup'), { button: 0, buttons: 1, clientX: 5, clientY: 6 })
    expect(ws.sent).toEqual([expect.objectContaining({ type: 'mouse', action: 'down', button: 'left' })])
  })
})

describe('BrowserExtensionSidePanel', () => {
  it('renders nothing without an open side panel', () => {
    const { container } = renderWithBrowserChrome(<BrowserExtensionSidePanel />)
    expect(container.textContent).toBe('')
  })

  it('sends its box size when the socket opens', async () => {
    renderWithBrowserChrome(<BrowserExtensionSidePanel />, fakeBrowserChrome({ extensionSurfaces: { popup: null, sidePanel } }))
    const ws = await socket()
    act(() => ws.open())
    // happy-dom lays nothing out, so the box falls back to the surface's own size.
    expect(ws.sent).toEqual([{ type: 'resize', width: 360, height: 500 }])
  })

  it('clamps a drag past 640 px and sends resize width 640', async () => {
    renderWithBrowserChrome(<BrowserExtensionSidePanel />, fakeBrowserChrome({ extensionSurfaces: { popup: null, sidePanel } }))
    const ws = await socket()
    const handle = screen.getByRole('separator', { name: 'Resize side panel' })
    fireEvent.pointerDown(handle, { clientX: 1000 })
    fireEvent.pointerMove(handle, { clientX: 200 })
    expect(screen.getByRole('complementary', { name: 'Notes side panel' }).style.width).toBe('640px')
    fireEvent.pointerUp(handle, { clientX: 200 })
    expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'resize', width: 640 }))
  })

  it('ArrowLeft on the handle widens the panel one step (PAN-8431)', async () => {
    renderWithBrowserChrome(<BrowserExtensionSidePanel />, fakeBrowserChrome({ extensionSurfaces: { popup: null, sidePanel } }))
    const ws = await socket()
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize side panel' }), { key: 'ArrowLeft' })
    expect(screen.getByRole('complementary', { name: 'Notes side panel' }).style.width).toBe('376px')
    expect(ws.sent).toContainEqual({ type: 'resize', width: 376, height: 500 })
  })

  it('sends extensionSidePanel open false from Close side panel', () => {
    const chrome = fakeBrowserChrome({ extensionSurfaces: { popup: null, sidePanel } })
    renderWithBrowserChrome(<BrowserExtensionSidePanel />, chrome)
    fireEvent.click(screen.getByRole('button', { name: 'Close side panel' }))
    expect(chrome.send).toHaveBeenCalledWith({ type: 'extensionSidePanel', extensionId: ID, open: false })
  })
})
