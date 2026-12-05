import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import type { StageContext } from '../types'
import { BrowserPane } from './BrowserPane'

// PAN-6038 (WI-14): the pane binds to a server tab (D-11) and streams it; no iframe.

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}))

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void

class FakeWebSocket {
  static readonly OPEN = 1
  static urls: string[] = []
  static sockets: FakeWebSocket[] = []
  readyState = 0
  binaryType = 'blob'
  private readonly listeners = new Map<string, Listener[]>()
  constructor(readonly url: string) {
    FakeWebSocket.urls.push(url)
    FakeWebSocket.sockets.push(this)
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  readonly sent: string[] = []
  send(data: string) {
    this.sent.push(data)
  }
  close() {}
  emit(type: string, event: { data?: unknown; code?: number; reason?: string } = {}) {
    if (type === 'open') this.readyState = 1
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

const socketFor = (tabId: string) => FakeWebSocket.sockets.findLast((socket) => socket.url.includes(`tabId=${tabId}&`))!

const DECK = 'deck-browser'
const ctx: StageContext = { workspaceId: DECK, openPane: () => {} }

const snapshot = (tabId: string, updatedAt: string) => ({
  tabId,
  owner: { kind: 'conversation', name: 'conv-a' },
  profileId: 'default',
  navStatus: { _tag: 'Idle' },
  lifecycle: { _tag: 'Live' },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt,
})

interface Call {
  readonly method: string
  readonly url: string
  readonly body: unknown
}
let calls: Call[]
let routes: (call: Call) => { status: number; body?: unknown }

const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status })

beforeEach(() => {
  calls = []
  FakeWebSocket.urls = []
  FakeWebSocket.sockets = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const call = { method: init.method ?? 'GET', url: input, body: init.body ? JSON.parse(String(init.body)) : undefined }
      calls.push(call)
      const answer = routes(call)
      return json(answer.status, answer.body)
    }),
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}),
  })
  usePanesStore.setState({ panesByWorkspace: { [DECK]: [] }, activePaneByWorkspace: {} })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const addPane = (spec: Partial<WorkspacePane>): WorkspacePane => {
  const paneId = usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', ...spec })
  return usePanesStore.getState().panesByWorkspace[DECK]!.find((pane) => pane.paneId === paneId)!
}
const storedPane = (paneId: string) => usePanesStore.getState().panesByWorkspace[DECK]!.find((pane) => pane.paneId === paneId)

describe('BrowserPane', () => {
  it('connects to /ws/browser for a stored tab that still exists and renders no iframe', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserOwner: { kind: 'floating' }, browserTabId: 'tab-7' })
    const { container } = render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('/ws/browser?tabId=tab-7'))).toBe(true))
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('canvas')).not.toBeNull()
  })

  it("attaches a conversation's newest tab and writes its id back to the pane", async () => {
    routes = (call) =>
      call.url === '/api/browser/tabs?conversation=conv-a'
        ? { status: 200, body: { tabs: [snapshot('old', '2026-12-05T01:00:00.000Z'), snapshot('new', '2026-12-05T02:00:00.000Z')], serverEpoch: 'e', revision: 1 } }
        : { status: 404, body: {} }
    const pane = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' } })
    render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('new'))
    expect(calls.some((call) => call.method === 'POST')).toBe(false)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=new'))).toBe(true))
  })

  it('opens a tab for a conversation that has none', async () => {
    routes = (call) =>
      call.method === 'POST' ? { status: 201, body: snapshot('fresh', 'x') } : { status: 200, body: { tabs: [], serverEpoch: 'e', revision: 0 } }
    const pane = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' } })
    render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('fresh'))
    expect(calls.find((call) => call.method === 'POST')).toEqual({
      method: 'POST',
      url: '/api/browser/tabs',
      body: { owner: { kind: 'conversation', name: 'conv-a' } },
    })
  })

  it('opens one tab even when React mounts the pane twice', async () => {
    routes = (call) => (call.method === 'POST' ? { status: 201, body: snapshot('once', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserOwner: { kind: 'floating' } })
    render(
      <StrictMode>
        <BrowserPane pane={pane} ctx={ctx} />
      </StrictMode>,
    )
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('once'))
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
  })

  it('opens a floating tab at the URL of a pane persisted before P2', async () => {
    routes = (call) => (call.method === 'POST' ? { status: 201, body: snapshot('legacy', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserInitialUrl: 'https://example.com/x' })
    render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('legacy'))
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({ owner: { kind: 'floating' }, url: 'https://example.com/x' })
  })

  it('shows why no tab opened when the tab limit is reached', async () => {
    routes = (call) => (call.method === 'POST' ? { status: 409, body: { error: 'tab_limit_reached', maxTabs: 32, message: 'Too many' } } : { status: 404, body: {} })
    const pane = addPane({})
    const { findByText } = render(<BrowserPane pane={pane} ctx={ctx} />)
    expect(await findByText('32 browser tabs are open, the most this browser allows. Close a tab in another browser pane, then try again.')).toBeTruthy()
  })
})

describe('popups (D-9)', () => {
  it('follows a popup with a way back, and returns when the popup closes itself', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserTabId: 'tab-7' })
    const { findByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=tab-7'))).toBe(true))
    const opener = socketFor('tab-7')
    act(() => {
      opener.emit('open')
      opener.emit('message', { data: JSON.stringify({ type: 'tab', snapshot: { ...snapshot('tab-7', 'x'), navStatus: { _tag: 'Success', url: 'https://shop.test/', title: 'Orders' } } }) })
      opener.emit('message', { data: JSON.stringify({ type: 'popup', tabId: 'popup-1' }) })
    })
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=popup-1'))).toBe(true))
    expect(await findByRole('button', { name: 'Return to Orders' })).toBeTruthy()
    const popupSocket = socketFor('popup-1')
    const before = FakeWebSocket.sockets.length
    act(() => {
      popupSocket.emit('open')
      popupSocket.emit('close', { code: 4404, reason: 'tab closed' })
    })
    await waitFor(() => expect(FakeWebSocket.sockets.length).toBeGreaterThan(before))
    expect(FakeWebSocket.sockets.at(-1)!.url).toContain('tabId=tab-7')
  })
})

describe('a closed tab (WI-19)', () => {
  it('opens exactly one new tab from "Open a new tab" and streams it', async () => {
    let opened = 0
    routes = (call) => {
      if (call.url === '/api/browser/tabs/dead') return { status: 200, body: snapshot('dead', 'x') }
      if (call.method === 'POST') return { status: 201, body: snapshot(`fresh-${++opened}`, 'x') }
      return { status: 404, body: {} }
    }
    const pane = addPane({ browserTabId: 'dead' })
    const { findByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=dead'))).toBe(true))
    const dead = socketFor('dead')
    act(() => {
      dead.emit('open')
      dead.emit('close', { code: 4404, reason: 'tab closed' })
    })
    fireEvent.click(await findByRole('button', { name: 'Open a new tab' }))
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=fresh-1'))).toBe(true))
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
    expect(FakeWebSocket.urls.filter((url) => url.includes('tabId=dead'))).toHaveLength(1)
    expect(storedPane(pane.paneId)?.browserTabId).toBe('fresh-1')
  })
})

describe('select menus (WI-18)', () => {
  it('opens the offered menu, sends the choice, and closes when the server withdraws it', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserTabId: 'tab-7' })
    const { findByRole, queryByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=tab-7'))).toBe(true))
    const socket = socketFor('tab-7')
    const menu = { type: 'selectMenu', id: 'menu-1', options: [{ label: 'Alpha', disabled: false }, { label: 'Bravo', disabled: false }], selectedIndex: 0, x: 0, y: 0, width: 100, height: 20 }
    act(() => {
      socket.emit('open')
      socket.emit('message', { data: JSON.stringify({ type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null }) })
      socket.emit('message', { data: JSON.stringify(menu) })
    })
    const listbox = await findByRole('listbox', { name: 'Page select options' })
    act(() => {
      listbox.querySelectorAll('[role="option"]')[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(socket.sent.map((data) => JSON.parse(data))).toContainEqual({ type: 'selectMenu', id: 'menu-1', index: 1 })
    expect(queryByRole('listbox')).toBeNull()
    act(() => socket.emit('message', { data: JSON.stringify({ ...menu, id: 'menu-2' }) }))
    expect(await findByRole('listbox')).toBeTruthy()
    act(() => socket.emit('message', { data: JSON.stringify({ type: 'selectMenuClosed', id: 'menu-2' }) }))
    await waitFor(() => expect(queryByRole('listbox')).toBeNull())
  })
})

describe('closing browser panes (D-12)', () => {
  it('closes the tab of a floating pane and keeps the tab of a conversation pane', async () => {
    routes = () => ({ status: 204 })
    const floating = addPane({ browserTabId: 'floating-tab' })
    const owned = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' }, browserTabId: 'owned-tab' })
    act(() => usePanesStore.getState().closePane(DECK, floating.paneId))
    act(() => usePanesStore.getState().closePane(DECK, owned.paneId))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/api/browser/tabs/floating-tab' })
  })

  it('focuses the open pane of the same conversation instead of adding another', () => {
    const first = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' } })
    const second = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' } })
    const floatingA = addPane({})
    const floatingB = addPane({})
    expect(second.paneId).toBe(first.paneId)
    expect(floatingA.paneId).not.toBe(floatingB.paneId)
  })
})
