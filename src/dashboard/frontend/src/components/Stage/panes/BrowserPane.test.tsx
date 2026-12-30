import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render as renderUi, waitFor } from '@testing-library/react'
import { StrictMode, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import { DialogProvider } from '../../DialogProvider'
import type { StageContext } from '../types'
import { BrowserPane } from './BrowserPane'

// PAN-6038 (WI-14): the pane binds to a server tab (D-11) and streams it; no iframe.
// PAN-6039 (WI-6): the chrome shell around it (context, tab strip slot, new-tab slot, pinned panes).

// The tab strip stub stands in for a chrome consumer: it shows what the context carries.
vi.mock('./browser/BrowserTabStrip', async () => {
  const { useBrowserChromeContext } = await import('./browser/browserChromeContext')
  return {
    BrowserTabStrip: () => {
      const chrome = useBrowserChromeContext()
      return (
        <div data-testid="tab-strip">
          <span data-testid="owner-tab-count">{chrome.ownerTabs.length}</span>
          <button type="button" onClick={() => chrome.tabId && chrome.actions.closeTab(chrome.tabId)}>
            Close shown tab
          </button>
          <button type="button" onClick={() => chrome.actions.setMuted('tab-8', true)}>
            Mute tab-8
          </button>
        </div>
      )
    },
  }
})

const render = (ui: ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderUi(ui, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}><DialogProvider>{children}</DialogProvider></QueryClientProvider> })
}

const EMPTY_LIST = { tabs: [], serverEpoch: 'e', revision: 0 }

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
      // The toolbar reads the profiles; an answer without the list is not one the server gives.
      const answer = call.url === '/api/browser/profiles' ? { status: 200, body: { profiles: [] } } : routes(call)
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
    routes = (call) =>
      call.method === 'POST'
        ? { status: 201, body: snapshot('once', 'x') }
        : call.url.startsWith('/api/browser/tabs?floatingGroup=')
          ? { status: 200, body: EMPTY_LIST }
          : { status: 404, body: {} }
    const pane = addPane({ browserOwner: { kind: 'floating' } })
    render(
      <StrictMode>
        <BrowserPane pane={pane} ctx={ctx} />
      </StrictMode>,
    )
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('once'))
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
  })

  it('opens a floating tab, in the pane\'s group, at the URL of a pane persisted before P2', async () => {
    routes = (call) =>
      call.method === 'POST' ? { status: 201, body: snapshot('legacy', 'x') } : { status: 200, body: EMPTY_LIST }
    const pane = addPane({ browserInitialUrl: 'https://example.com/x' })
    render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('legacy'))
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      owner: { kind: 'floating', group: pane.paneId },
      url: 'https://example.com/x',
    })
  })

  it('lists the open tabs at the tab limit, and opens its own tab when one is closed there (PAN-7711)', async () => {
    let full = true
    routes = (call) => {
      if (call.url === '/api/browser/open-tabs') {
        const tab = {
          tabId: 'old', url: 'https://a.test/', title: 'Old report', owner: { kind: 'issue', issueId: 'PAN-9' }, ownerTitle: null, work: 'finished', finishedAt: null,
          openedAt: '2026-11-01T00:00:00.000Z', loaded: false, hidden: false, use: null, closable: true,
        }
        return { status: 200, body: { maxTabs: 32, tabs: full ? [tab] : [] } }
      }
      if (call.method === 'DELETE') {
        full = false
        return { status: 204 }
      }
      if (call.method !== 'POST') return { status: 200, body: EMPTY_LIST }
      return full ? { status: 409, body: { error: 'tab_limit_reached', maxTabs: 32, message: 'Too many' } } : { status: 201, body: snapshot('mine', 'x') }
    }
    const pane = addPane({})
    const { findByText, findByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    expect(await findByText('32 browser tabs are open, the most this browser allows.')).toBeTruthy()
    fireEvent.click(await findByRole('button', { name: 'Close Old report' }))
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('mine'))
  })
})

describe('popups (D-9, PAN-6039)', () => {
  it('shows a popup as the active tab and returns to its opener when the popup closes itself', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserTabId: 'tab-7' })
    const { queryByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=tab-7'))).toBe(true))
    const opener = socketFor('tab-7')
    const popupSnapshot = { ...snapshot('popup-1', 'y'), openerTabId: 'tab-7' }
    act(() => {
      opener.emit('open')
      opener.emit('message', { data: JSON.stringify({ type: 'tab', snapshot: { ...snapshot('tab-7', 'x'), navStatus: { _tag: 'Success', url: 'https://shop.test/', title: 'Orders' } } }) })
      opener.emit('message', { data: JSON.stringify({ type: 'tabs', tabs: [snapshot('tab-7', 'x'), popupSnapshot] }) })
      opener.emit('message', { data: JSON.stringify({ type: 'popup', tabId: 'popup-1' }) })
    })
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=popup-1'))).toBe(true))
    expect(storedPane(pane.paneId)?.browserTabId).toBe('popup-1')
    expect(queryByRole('button', { name: /^Return to/ })).toBeNull()
    const popupSocket = socketFor('popup-1')
    const before = FakeWebSocket.sockets.length
    act(() => {
      popupSocket.emit('open')
      popupSocket.emit('message', { data: JSON.stringify({ type: 'tab', snapshot: popupSnapshot }) })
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
      if (call.url.startsWith('/api/browser/tabs?floatingGroup=')) return { status: 200, body: EMPTY_LIST }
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

describe('dashboard hand-off (PAN-6219)', () => {
  it('shows the hand-off prompt and closes it only for its own id', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-8' ? { status: 200, body: snapshot('tab-8', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserTabId: 'tab-8' })
    const { findByRole, queryByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=tab-8'))).toBe(true))
    const socket = socketFor('tab-8')
    act(() => {
      socket.emit('open')
      socket.emit('message', { data: JSON.stringify({ type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null }) })
      socket.emit('message', {
        data: JSON.stringify({ type: 'dashboardHandoff', id: 'h1', route: 'bots', connect: 'hermes', origin: 'https://botstogether.overdeck.ai' }),
      })
    })
    const name = "This page links to Overdeck's Bots page"
    expect(await findByRole('dialog', { name })).toBeTruthy()
    act(() => socket.emit('message', { data: JSON.stringify({ type: 'dashboardHandoffClosed', id: 'other' }) }))
    expect(queryByRole('dialog', { name })).toBeTruthy()
    act(() => socket.emit('message', { data: JSON.stringify({ type: 'dashboardHandoffClosed', id: 'h1' }) }))
    await waitFor(() => expect(queryByRole('dialog', { name })).toBeNull())
  })
})

describe('closing browser panes (D-12, PAN-6039 D-18)', () => {
  it("closes every tab of a floating pane's group and keeps the tabs of a conversation pane", async () => {
    routes = (call) =>
      call.method === 'GET'
        ? { status: 200, body: { tabs: [snapshot('floating-tab', 'x'), snapshot('floating-tab-2', 'y')], serverEpoch: 'e', revision: 1 } }
        : { status: 204 }
    const floating = addPane({ browserTabId: 'floating-tab' })
    const owned = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' }, browserTabId: 'owned-tab' })
    act(() => usePanesStore.getState().closePane(DECK, floating.paneId))
    act(() => usePanesStore.getState().closePane(DECK, owned.paneId))
    await waitFor(() => expect(calls).toHaveLength(3))
    expect(calls[0]).toMatchObject({ method: 'GET', url: `/api/browser/tabs?floatingGroup=${floating.paneId}` })
    expect(calls.slice(1).map((call) => `${call.method} ${call.url}`).sort()).toEqual([
      'DELETE /api/browser/tabs/floating-tab',
      'DELETE /api/browser/tabs/floating-tab-2',
    ])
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

describe('chrome shell (PAN-6039, §6.6)', () => {
  const streamTab = async (pane: WorkspacePane, tabId: string) => {
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes(`tabId=${tabId}`))).toBe(true))
    const socket = socketFor(tabId)
    act(() => socket.emit('open'))
    return socket
  }

  it('gives context consumers the owner tabs of a tabs output', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' }, browserTabId: 'tab-7' })
    const { findByTestId } = render(<BrowserPane pane={pane} ctx={ctx} />)
    const socket = await streamTab(pane, 'tab-7')
    act(() => socket.emit('message', { data: JSON.stringify({ type: 'tabs', tabs: [snapshot('tab-7', 'x'), snapshot('tab-8', 'y')] }) }))
    await waitFor(async () => expect((await findByTestId('owner-tab-count')).textContent).toBe('2'))
  })

  it('draws the new-tab slot over the stream for a tab with no page, and not for a loaded page', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' }, browserTabId: 'tab-7' })
    const { container } = render(<BrowserPane pane={pane} ctx={ctx} />)
    const socket = await streamTab(pane, 'tab-7')
    act(() => socket.emit('message', { data: JSON.stringify({ type: 'tab', snapshot: snapshot('tab-7', 'x') }) }))
    await waitFor(() => expect(container.querySelector('[data-browser-slot="newtab"]')).not.toBeNull())
    act(() =>
      socket.emit('message', {
        data: JSON.stringify({ type: 'tab', snapshot: { ...snapshot('tab-7', 'x'), navStatus: { _tag: 'Success', url: 'https://a.test/', title: 'A' } } }),
      }),
    )
    await waitFor(() => expect(container.querySelector('[data-browser-slot="newtab"]')).toBeNull())
  })

  it('adds a second pane for a pinned tab of the same owner and draws no tab strip in it', async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 404, body: {} })
    const pinned = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' }, browserTabId: 'tab-7', browserPinnedTab: true })
    const owner = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' } })
    expect(owner.paneId).not.toBe(pinned.paneId)
    const { container, queryByTestId } = render(<BrowserPane pane={pinned} ctx={ctx} />)
    await streamTab(pinned, 'tab-7')
    expect(container.querySelector('[data-browser-pane]')).not.toBeNull()
    expect(queryByTestId('tab-strip')).toBeNull()
  })

  it("closes the pane when the owner's only tab is closed", async () => {
    routes = (call) =>
      call.url === '/api/browser/tabs/tab-7' && call.method === 'GET' ? { status: 200, body: snapshot('tab-7', 'x') } : { status: 204 }
    const pane = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' }, browserTabId: 'tab-7' })
    const { findByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    const socket = await streamTab(pane, 'tab-7')
    act(() => socket.emit('message', { data: JSON.stringify({ type: 'tabs', tabs: [snapshot('tab-7', 'x')] }) }))
    fireEvent.click(await findByRole('button', { name: 'Close shown tab' }))
    await waitFor(() => expect(storedPane(pane.paneId)).toBeUndefined())
    expect(calls).toContainEqual(expect.objectContaining({ method: 'DELETE', url: '/api/browser/tabs/tab-7' }))
  })

  it('mutes a tab that is not shown by showing it first, then muting it once its stream can take input', async () => {
    routes = (call) => (call.url.startsWith('/api/browser/tabs/tab-') ? { status: 200, body: snapshot(call.url.split('/').at(-1)!, 'x') } : { status: 404, body: {} })
    const pane = addPane({ browserOwner: { kind: 'conversation', name: 'conv-a' }, browserTabId: 'tab-7' })
    const { findByRole } = render(<BrowserPane pane={pane} ctx={ctx} />)
    await streamTab(pane, 'tab-7')
    fireEvent.click(await findByRole('button', { name: 'Mute tab-8' }))
    await waitFor(() => expect(storedPane(pane.paneId)?.browserTabId).toBe('tab-8'))
    const next = await streamTab(pane, 'tab-8')
    act(() => next.emit('message', { data: JSON.stringify({ type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null }) }))
    await waitFor(() => expect(next.sent.map((data) => JSON.parse(data))).toContainEqual({ type: 'adjust', muted: true }))
  })
})

describe('native desktop tabs (PAN-6050 WI-9)', () => {
  const nativeSnapshot = () => ({ ...snapshot('tab-7', 'x'), render: 'desktop' })
  const showNative = async () => {
    routes = (call) => (call.url === '/api/browser/tabs/tab-7' ? { status: 200, body: nativeSnapshot() } : { status: 404, body: {} })
    const pane = addPane({ browserOwner: { kind: 'floating' }, browserTabId: 'tab-7' })
    const view = render(<BrowserPane pane={pane} ctx={ctx} />)
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=tab-7'))).toBe(true))
    act(() => socketFor('tab-7').emit('message', { data: JSON.stringify({ type: 'tab', snapshot: nativeSnapshot() }) }))
    return view
  }

  it('shows the native slot instead of the stream in the desktop app (ac3)', async () => {
    const browser = { onCreateTab: () => () => {}, onCloseTab: () => () => {}, onPointer: () => () => {}, onViewerSize: () => () => {}, onPainting: () => () => {}, reportHostReady: () => {}, registerGuest: () => {}, reportShown: () => {} }
    vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, browser, onMenuAction: () => () => undefined })
    const { container } = await showNative()
    await waitFor(() => expect(container.querySelector('[data-native-slot="tab-7"]')).not.toBeNull())
    expect(container.querySelector('canvas')).toBeNull()
    // WI-10: the pane keeps its outputs through an outputs-only viewer.
    await waitFor(() => expect(FakeWebSocket.urls.some((url) => url.includes('tabId=tab-7') && url.includes('frames=0'))).toBe(true))
  })

  it('keeps streaming a native tab outside the desktop app (ac3)', async () => {
    const { container } = await showNative()
    expect(container.querySelector('[data-native-slot]')).toBeNull()
    expect(container.querySelector('canvas')).not.toBeNull()
  })
})
