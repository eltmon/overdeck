import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
