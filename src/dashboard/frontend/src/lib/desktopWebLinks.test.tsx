import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openDesktopWebLink } from './browserLinkRouting'
import { useDesktopWebLinks } from './desktopWebLinks'
import { usePanesStore } from './panesStore'

// PAN-6050 WI-21 (D-17): links macOS opens with the desktop app become host tabs.

const opened = { tabId: 't-new' }
const deps = () => ({ openBrowserTab: vi.fn(async () => opened as never) })
const deck = (activePaneId: string | null) => ({ deckKey: 'deck', activePaneId, openBrowserBeside: vi.fn(() => 'p-beside'), revealPane: vi.fn() })

beforeEach(() => {
  usePanesStore.setState({
    panesByWorkspace: {
      deck: [
        { paneId: 'p-browser', paneType: 'browser', browserOwner: { kind: 'issue', issueId: 'PAN-1' } },
        { paneId: 'p-term', paneType: 'terminal' },
      ] as never,
    },
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('openDesktopWebLink', () => {
  it("opens the link in the shown browser pane, as that pane's owner", async () => {
    const d = deps()
    const target = deck('p-browser')
    expect(await openDesktopWebLink('https://example.com/', target, d)).toBe(true)
    expect(d.openBrowserTab).toHaveBeenCalledWith({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://example.com/' })
    expect(usePanesStore.getState().panesByWorkspace['deck']!.find((pane) => pane.paneId === 'p-browser')?.browserTabId).toBe('t-new')
    expect(target.revealPane).toHaveBeenCalledWith('p-browser')
  })

  it('opens a floating tab beside the active pane when it is not a browser pane', async () => {
    const d = deps()
    const target = deck('p-term')
    await openDesktopWebLink('file:///tmp/x.html', target, d)
    expect(target.openBrowserBeside).toHaveBeenCalledWith({ owner: { kind: 'floating' }, url: 'file:///tmp/x.html' })
    expect(d.openBrowserTab).not.toHaveBeenCalled()
  })

  it('opens a floating tab with no deck shown, and refuses other schemes', async () => {
    const d = deps()
    await openDesktopWebLink('http://localhost:5173/', null, d)
    expect(d.openBrowserTab).toHaveBeenCalledWith({ owner: { kind: 'floating' }, url: 'http://localhost:5173/' })
    expect(await openDesktopWebLink('mailto:a@example.com', null, d)).toBe(false)
  })
})

describe('useDesktopWebLinks', () => {
  it('subscribes to the bridge in the desktop app and unsubscribes on unmount', () => {
    const off = vi.fn()
    const onWebLinkOpen = vi.fn(() => off)
    vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, onWebLinkOpen })
    const { unmount } = renderHook(() => useDesktopWebLinks())
    expect(onWebLinkOpen).toHaveBeenCalledTimes(1)
    unmount()
    expect(off).toHaveBeenCalled()
  })

  it('does nothing outside the desktop app', () => {
    const onWebLinkOpen = vi.fn()
    vi.stubGlobal('overdeckBridge', { isDesktopApp: () => false, onWebLinkOpen })
    renderHook(() => useDesktopWebLinks())
    expect(onWebLinkOpen).not.toHaveBeenCalled()
  })
})
