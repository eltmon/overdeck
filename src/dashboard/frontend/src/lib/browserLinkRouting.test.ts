import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toastMocks = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMocks }))

import { usePanesStore } from './panesStore'
import { routeBrowserLink, type BrowserLinkDeck, type BrowserLinkRoutingDeps } from './browserLinkRouting'

const DECK = 'deck-links'
const OWNER = { kind: 'conversation' as const, name: 'conv-links' }

const tab = (tabId: string, url: string): BrowserTabSnapshot => ({
  tabId,
  owner: OWNER,
  profileId: 'default',
  navStatus: { _tag: 'Success', url, title: url },
  lifecycle: { _tag: 'Live' },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
})

let deps: BrowserLinkRoutingDeps
let deck: BrowserLinkDeck
let openBrowserBeside: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  openBrowserBeside = vi.fn((input: { owner: BrowserTabOwner; url?: string }) =>
    usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', browserOwner: input.owner, browserInitialUrl: input.url }),
  )
  deck = { deckKey: DECK, openBrowserBeside }
  deps = {
    readOpenLinksIn: vi.fn(async () => 'overdeck'),
    listOwnerTabs: vi.fn(async () => []),
    openBrowserTab: vi.fn(async ({ owner, url }) => ({ ...tab('new-tab', url!), owner })),
    openSystem: vi.fn(async () => {}),
    reportFallback: vi.fn(),
  }
})

describe('routeBrowserLink', () => {
  it('activates an owner tab already showing the URL without opening a new tab', async () => {
    const paneId = usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', browserOwner: OWNER, browserTabId: 'old' })
    vi.mocked(deps.listOwnerTabs).mockResolvedValue([tab('already-open', 'https://example.test/path')])

    await routeBrowserLink({ url: 'https://example.test/path', owner: OWNER, modifiers: { shift: false, mod: false }, deck }, deps)

    expect(deps.openBrowserTab).not.toHaveBeenCalled()
    expect(openBrowserBeside).not.toHaveBeenCalled()
    expect(usePanesStore.getState().panesByWorkspace[DECK].find((pane) => pane.paneId === paneId)?.browserTabId).toBe('already-open')
  })

  it('opens a new owner tab in an existing pane and leaves it in the background with Ctrl or Cmd', async () => {
    const paneId = usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', browserOwner: OWNER, browserTabId: 'shown' })
    await routeBrowserLink({ url: 'https://new.test/', owner: OWNER, modifiers: { shift: false, mod: true }, deck }, deps)
    expect(deps.openBrowserTab).toHaveBeenCalledWith({ owner: OWNER, url: 'https://new.test/' })
    expect(usePanesStore.getState().panesByWorkspace[DECK].find((pane) => pane.paneId === paneId)?.browserTabId).toBe('shown')
  })

  it('opens beside the current pane when the owner has no browser pane', async () => {
    await routeBrowserLink({ url: 'https://new.test/', owner: OWNER, modifiers: { shift: false, mod: false }, deck }, deps)
    expect(openBrowserBeside).toHaveBeenCalledWith({ owner: OWNER, url: 'https://new.test/' })
  })

  it('inverts the configured destination while Shift is held', async () => {
    await routeBrowserLink({ url: 'https://system.test/', owner: OWNER, modifiers: { shift: true, mod: false }, deck }, deps)
    expect(deps.openSystem).toHaveBeenCalledWith('https://system.test/')
  })

  it('uses the system browser when no Stage deck is mounted', async () => {
    await routeBrowserLink({ url: 'https://system.test/', owner: OWNER, modifiers: { shift: false, mod: false }, deck: null }, deps)
    expect(deps.openSystem).toHaveBeenCalledWith('https://system.test/')
    expect(deps.readOpenLinksIn).not.toHaveBeenCalled()
  })

  // PAN-6047 WI-13 (D-11): a linked conversation's links open in that linked owner's browser.
  it('opens a link clicked in a linked conversation in a tab owned by that linked conversation', async () => {
    const linked = { kind: 'conversation' as const, name: '@env-1/abc' }
    await routeBrowserLink({ url: 'http://localhost:5173/', owner: linked, modifiers: { shift: false, mod: false }, deck }, deps)
    expect(openBrowserBeside).toHaveBeenCalledWith({ owner: linked, url: 'http://localhost:5173/' })
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
    usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', browserOwner: linked })
    await routeBrowserLink({ url: 'http://localhost:3000/', owner: linked, modifiers: { shift: false, mod: false }, deck }, deps)
    expect(deps.openBrowserTab).toHaveBeenLastCalledWith({ owner: linked, url: 'http://localhost:3000/' })
  })
})

// PAN-6647: a failure in the Overdeck branch falls back to the system browser with a warning toast.
describe('routeBrowserLink browser fallback (PAN-6647)', () => {
  it('falls back to the system browser and reports the failure when listing owner tabs rejects', async () => {
    vi.mocked(deps.listOwnerTabs).mockRejectedValue(new Error('The browser request failed (500).'))

    const resolved = await routeBrowserLink({ url: 'https://example.test/pr/1', owner: OWNER, modifiers: { shift: false, mod: false }, deck }, deps)

    expect(deps.reportFallback).toHaveBeenCalledTimes(1)
    expect(deps.reportFallback).toHaveBeenCalledWith('https://example.test/pr/1', 'The browser request failed (500).')
    expect(deps.openSystem).toHaveBeenCalledTimes(1)
    expect(deps.openSystem).toHaveBeenCalledWith('https://example.test/pr/1')
    expect(openBrowserBeside).not.toHaveBeenCalled()
    expect(resolved).toBe(true)
  })

  it('falls back to the system browser and leaves the pane untouched when opening a new tab rejects', async () => {
    const paneId = usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', browserOwner: OWNER, browserTabId: 'shown' })
    vi.mocked(deps.openBrowserTab).mockRejectedValue(new Error('The browser request failed (503).'))

    await routeBrowserLink({ url: 'https://example.test/pr/2', owner: OWNER, modifiers: { shift: false, mod: false }, deck }, deps)

    expect(deps.reportFallback).toHaveBeenCalledWith('https://example.test/pr/2', 'The browser request failed (503).')
    expect(deps.openSystem).toHaveBeenCalledWith('https://example.test/pr/2')
    expect(usePanesStore.getState().panesByWorkspace[DECK].find((pane) => pane.paneId === paneId)?.browserTabId).toBe('shown')
  })

  it('still resolves true when the system-browser fallback itself rejects', async () => {
    vi.mocked(deps.listOwnerTabs).mockRejectedValue(new Error('network error'))
    vi.mocked(deps.openSystem).mockRejectedValue(new Error('popup blocked'))

    const resolved = await routeBrowserLink({ url: 'https://example.test/pr/3', owner: OWNER, modifiers: { shift: false, mod: false }, deck }, deps)

    expect(resolved).toBe(true)
    expect(deps.reportFallback).toHaveBeenCalledTimes(1)
  })

  it('never reports a fallback when opening a link in Overdeck succeeds', async () => {
    await routeBrowserLink({ url: 'https://example.test/pr/4', owner: OWNER, modifiers: { shift: false, mod: false }, deck }, deps)
    expect(deps.reportFallback).not.toHaveBeenCalled()
  })

  describe('with DEFAULT_DEPS', () => {
    const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response
    let fetchMock: ReturnType<typeof vi.fn>
    let openSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/browser/settings')) return json({ openLinksIn: 'overdeck' })
        if (url.startsWith('/api/browser/tabs')) return json({}, 500)
        return json({}, 404)
      })
      vi.stubGlobal('fetch', fetchMock)
      openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
      toastMocks.warning.mockClear()
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      openSpy.mockRestore()
    })

    it('warns through sonner and opens the system browser when the real dependencies fail', async () => {
      const defaultDeck: BrowserLinkDeck = { deckKey: DECK, openBrowserBeside: vi.fn() }

      await routeBrowserLink({ url: 'https://example.test/pr/1', owner: OWNER, modifiers: { shift: false, mod: false }, deck: defaultDeck })

      expect(toastMocks.warning).toHaveBeenCalledTimes(1)
      const [message, options] = toastMocks.warning.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
      expect(message).toMatch(/^Couldn't open the link in Overdeck's browser: The browser request failed \(500\)\./)
      expect(options.action.label).toBe('Open link')
      expect(openSpy).toHaveBeenCalledWith('https://example.test/pr/1', '_blank', 'noopener,noreferrer')

      openSpy.mockClear()
      options.action.onClick()
      expect(openSpy).toHaveBeenCalledWith('https://example.test/pr/1', '_blank', 'noopener,noreferrer')
    })
  })
})
