import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserExtensionToolbarItem } from '@overdeck/contracts'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../../../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}))

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../../../test-utils/browserChrome'
import { BrowserExtensionIcons } from '../BrowserExtensionIcons'
import { BrowserExtensionPrompts } from '../BrowserExtensionPrompts'
import { BrowserExtensionsButton, EXTENSIONS_HINT_KEY } from '../BrowserExtensionsButton'
import { BrowserExtensionStoreBar } from '../BrowserExtensionStoreBar'

// PAN-6048 WI-21: the pane's extension toolbar, menu, prompts, store bar and hint (§6).

const ID = 'cjpalhdlnbpafiamejdnhcphjbkeiagm'

const item = (over: Partial<BrowserExtensionToolbarItem> = {}): BrowserExtensionToolbarItem => ({
  extensionId: ID,
  name: 'Blocker',
  iconUrl: null,
  title: 'Blocker on this page',
  badgeText: '12',
  badgeColor: '#a00',
  enabled: true,
  hasPopup: true,
  pinned: false,
  sidePanel: false,
  options: true,
  commands: [],
  ...over,
})

beforeEach(() => {
  localStorage.setItem(EXTENSIONS_HINT_KEY, '1')
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('BrowserExtensionsButton', () => {
  it('shows the partition message when extensions do not run in the profile', () => {
    const chrome = fakeBrowserChrome({
      extensionToolbar: { items: [], state: 'ineligible', message: "Extensions don't run in the Incognito profile." },
    })
    renderWithBrowserChrome(<BrowserExtensionsButton />, chrome)
    fireEvent.click(screen.getByRole('button', { name: 'Extensions' }))
    expect(screen.getByText("Extensions don't run in the Incognito profile.")).toBeTruthy()
  })

  it('shows the empty state and the footer actions', () => {
    renderWithBrowserChrome(<BrowserExtensionsButton />, fakeBrowserChrome({ extensionToolbar: { items: [], state: 'loaded', message: null } }))
    fireEvent.click(screen.getByRole('button', { name: 'Extensions' }))
    expect(screen.getByText('No extensions in this profile.')).toBeTruthy()
    expect(screen.getByText('Add from Chrome Web Store…')).toBeTruthy()
    expect(screen.getByText('Manage extensions')).toBeTruthy()
  })

  it('sends extensionPin when Pin is pressed', () => {
    const chrome = fakeBrowserChrome({ extensionToolbar: { items: [item()], state: 'loaded', message: null } })
    renderWithBrowserChrome(<BrowserExtensionsButton />, chrome)
    fireEvent.click(screen.getByRole('button', { name: 'Extensions' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    expect(chrome.send).toHaveBeenCalledWith({ type: 'extensionPin', extensionId: ID, pinned: true })
  })

  it('dismisses the hint for good when the menu opens', () => {
    localStorage.removeItem(EXTENSIONS_HINT_KEY)
    renderWithBrowserChrome(<BrowserExtensionsButton />, fakeBrowserChrome({ extensionToolbar: { items: [item()], state: 'loaded', message: null } }))
    fireEvent.click(screen.getByRole('button', { name: 'Extensions' }))
    expect(screen.queryByText('Your extensions live here. Pin one to keep it on the toolbar.')).toBeNull()
    expect(localStorage.getItem(EXTENSIONS_HINT_KEY)).toBe('1')
  })

  it('shows the one-time hint once, until Got it', () => {
    localStorage.removeItem(EXTENSIONS_HINT_KEY)
    renderWithBrowserChrome(<BrowserExtensionsButton />, fakeBrowserChrome({ extensionToolbar: { items: [item()], state: 'loaded', message: null } }))
    expect(screen.getByText('Your extensions live here. Pin one to keep it on the toolbar.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByText('Your extensions live here. Pin one to keep it on the toolbar.')).toBeNull()
    expect(localStorage.getItem(EXTENSIONS_HINT_KEY)).toBe('1')
  })
})

describe('BrowserExtensionIcons', () => {
  it('renders a pinned icon with its badge text and sends extensionAction on click', () => {
    const chrome = fakeBrowserChrome({ extensionToolbar: { items: [item({ pinned: true })], state: 'loaded', message: null } })
    renderWithBrowserChrome(<BrowserExtensionIcons />, chrome)
    const icon = screen.getByRole('button', { name: 'Blocker on this page' })
    expect(icon.textContent).toContain('12')
    fireEvent.click(icon)
    expect(chrome.send).toHaveBeenCalledWith({ type: 'extensionAction', extensionId: ID })
  })

  it('draws the initial when there is no icon or the icon does not load', () => {
    const chrome = fakeBrowserChrome({
      extensionToolbar: { items: [item({ pinned: true }), item({ extensionId: 'nngceckbapebfimnlniiiahkandclblb', name: 'zeta', title: 'Zeta', pinned: true, iconUrl: '/broken.png' })], state: 'loaded', message: null },
    })
    const { container } = renderWithBrowserChrome(<BrowserExtensionIcons />, chrome)
    expect(screen.getByRole('button', { name: 'Blocker on this page' }).textContent).toContain('B')
    fireEvent.error(container.querySelector('img')!)
    expect(screen.getByRole('button', { name: 'Zeta' }).textContent).toContain('Z')
    expect(container.querySelector('img')).toBeNull()
  })

  it('renders no icon for an unpinned extension', () => {
    renderWithBrowserChrome(<BrowserExtensionIcons />, fakeBrowserChrome({ extensionToolbar: { items: [item()], state: 'loaded', message: null } }))
    expect(screen.queryByRole('button', { name: 'Blocker on this page' })).toBeNull()
  })
})

describe('BrowserExtensionPrompts', () => {
  it('answers a permission prompt with Allow', () => {
    const chrome = fakeBrowserChrome({
      extensionPrompt: { requestId: 'r-1', kind: 'permissions', extensionId: ID, name: 'Blocker', warnings: ['Read your browsing history'], hostAccess: [] },
    })
    renderWithBrowserChrome(<BrowserExtensionPrompts />, chrome)
    expect(screen.getByText('"Blocker" wants more access')).toBeTruthy()
    expect(screen.getByText('Read your browsing history')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(chrome.send).toHaveBeenCalledWith({ type: 'extensionPromptAnswer', requestId: 'r-1', allow: true })
    expect(chrome.dismissExtensionPrompt).toHaveBeenCalled()
  })
})

describe('BrowserExtensionStoreBar', () => {
  it('offers Add to Overdeck on a store page, and reads the preview when pressed', async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null })
        return new Response(JSON.stringify({ code: 'not_found' }), { status: 404 })
      }),
    )
    renderWithBrowserChrome(<BrowserExtensionStoreBar />, fakeBrowserChrome({ extensionStoreOffer: { extensionId: ID, installed: false } }))
    expect(screen.getByText('Add this extension to Overdeck')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add to Overdeck' }))
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/browser/extensions/preview', body: { webstore: ID } }))
  })

  it('says Installed in Overdeck when it is installed', () => {
    renderWithBrowserChrome(<BrowserExtensionStoreBar />, fakeBrowserChrome({ extensionStoreOffer: { extensionId: ID, installed: true } }))
    expect(screen.getByText('Installed in Overdeck')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add to Overdeck' })).toBeNull()
  })

  it('renders nothing off the store', () => {
    const { container } = renderWithBrowserChrome(<BrowserExtensionStoreBar />, fakeBrowserChrome())
    expect(container.textContent).toBe('')
  })
})
