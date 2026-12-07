import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { useNativeSpellingStore } from './native/nativeSpellingStore'
import type { BrowserContextMenuOffer } from './browserChromeContext'
import { BrowserContextMenu, CLIPBOARD_BLOCKED } from './BrowserContextMenu'

// PAN-6039 (WI-29, FR-9): the page context menu.

const offer = (over: Partial<BrowserContextMenuOffer> = {}): BrowserContextMenuOffer => ({
  id: 'menu-1',
  x: 10,
  y: 20,
  linkUrl: null,
  imageUrl: null,
  selectionText: '',
  editable: false,
  anchor: null,
  ...over,
})

const withClipboard = (clipboard: Partial<Clipboard>) => Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true })

afterEach(() => vi.restoreAllMocks())

describe('BrowserContextMenu', () => {
  it('offers the link actions for a link', () => {
    const chrome = fakeBrowserChrome({ ui: { contextMenu: offer({ linkUrl: 'https://a.test/next' }) } })
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    for (const name of ['Open link in new tab', 'Open link in system browser', 'Copy link address']) {
      expect(screen.getByRole('menuitem', { name })).toBeTruthy()
    }
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open link in new tab' }))
    expect(chrome.actions.newTab).toHaveBeenCalledWith('https://a.test/next', { background: true })
    expect(chrome.actions.closeContextMenu).toHaveBeenCalled()
  })

  it("inspects the right-clicked element and closes the menu (PAN-6049)", () => {
    const chrome = fakeBrowserChrome({ ui: { contextMenu: offer({ id: 'm1' }) } })
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Inspect' }))
    expect(chrome.actions.inspect).toHaveBeenCalledWith('m1')
    expect(chrome.actions.closeContextMenu).toHaveBeenCalled()
  })

  it("pastes this viewer's clipboard into an editable target", async () => {
    withClipboard({ readText: vi.fn(async () => 'abc') })
    const chrome = fakeBrowserChrome({ ui: { contextMenu: offer({ editable: true }) } })
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Paste' }))
    await waitFor(() => expect(chrome.send).toHaveBeenCalledWith({ type: 'paste', text: 'abc' }))
  })

  it('says so when the browser refuses to read the clipboard', async () => {
    withClipboard({ readText: vi.fn(async () => Promise.reject(new Error('denied'))) })
    renderWithBrowserChrome(<BrowserContextMenu />, fakeBrowserChrome({ ui: { contextMenu: offer({ editable: true }) } }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Paste' }))
    expect((await screen.findByRole('alert')).textContent).toBe(CLIPBOARD_BLOCKED)
  })

  it('saves an image through the host and copies the page URL here', async () => {
    const writeText = vi.fn(async () => undefined)
    withClipboard({ writeText })
    const chrome = fakeBrowserChrome({ ui: { contextMenu: offer({ imageUrl: 'https://a.test/cat.png' }) } })
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Save image' }))
    expect(chrome.send).toHaveBeenCalledWith({ type: 'contextAction', menuId: 'menu-1', action: 'saveImage' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy page URL' }))
    expect(writeText).toHaveBeenCalledWith('https://shop.test/orders')
  })

  // PAN-6048 §5.12: extension items.
  const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm'
  const entry = (itemId: string, title: string) => ({ extensionId: A, itemId, title, type: 'normal' as const, checked: false, enabled: true, parentId: null })

  it('renders one extension item after a separator and sends extensionMenuAction', () => {
    const chrome = fakeBrowserChrome({ ui: { contextMenu: offer({ id: 'm9', extensionItems: [entry('save', 'Save to Probe')] }) } })
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    const saved = screen.getByRole('menuitem', { name: 'Save to Probe' })
    expect(saved.previousElementSibling?.getAttribute('role')).toBe('separator')
    fireEvent.click(saved)
    expect(chrome.send).toHaveBeenCalledWith({ type: 'extensionMenuAction', menuId: 'm9', extensionId: A, itemId: 'save' })
    expect(chrome.actions.closeContextMenu).toHaveBeenCalled()
  })

  it('groups two items of one extension in a submenu named after it', () => {
    const chrome = fakeBrowserChrome({
      extensionToolbar: {
        items: [{ extensionId: A, name: 'Probe', iconUrl: null, title: 'Probe', badgeText: '', badgeColor: null, enabled: true, hasPopup: false, pinned: false, sidePanel: false, options: false, commands: [] }],
        state: 'loaded',
        message: null,
      },
      ui: { contextMenu: offer({ extensionItems: [entry('one', 'First'), entry('two', 'Second')] }) },
    })
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    expect(screen.queryByRole('menuitem', { name: 'First' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Probe ›' }))
    const submenu = screen.getByRole('menu', { name: 'Probe' })
    expect([...submenu.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent)).toEqual(['First', 'Second'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Second' }))
    expect(chrome.send).toHaveBeenCalledWith({ type: 'extensionMenuAction', menuId: 'menu-1', extensionId: A, itemId: 'two' })
  })
})

describe('spelling on a native desktop tab (PAN-6050 WI-15, D-16)', () => {
  const nativeChrome = (render: 'desktop' | 'server' = 'desktop') =>
    fakeBrowserChrome({ snapshot: { ...browserTestSnapshot(), render }, ui: { contextMenu: offer({ editable: true }) } })
  const spell = (tabId: string, misspelledWord: string, suggestions: string[]) =>
    useNativeSpellingStore.getState().set(tabId, { misspelledWord, suggestions })

  it('shows at most five suggestions for a misspelled word (ac1)', () => {
    const chrome = nativeChrome()
    spell(chrome.tabId!, 'teh', ['the', 'tea', 'ten', 'tech', 'tee', 'tel', 'ted'])
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    for (const name of ['the', 'tea', 'ten', 'tech', 'tee']) expect(screen.getByRole('menuitem', { name })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'tel' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Add to dictionary' })).toBeTruthy()
  })

  it('shows a disabled "No suggestions" when there are none (ac2), and adds the word to the dictionary', () => {
    const chooseSpelling = vi.fn()
    vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, browser: { chooseSpelling } })
    const chrome = nativeChrome()
    spell(chrome.tabId!, 'Overdeck', [])
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    expect((screen.getByRole('menuitem', { name: 'No suggestions' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to dictionary' }))
    expect(chooseSpelling).toHaveBeenCalledWith(chrome.tabId, 'addToDictionary', 'Overdeck')
    vi.unstubAllGlobals()
  })

  it('shows no spelling group on a streamed tab (ac4)', () => {
    const chrome = nativeChrome('server')
    spell(chrome.tabId!, 'teh', ['the'])
    renderWithBrowserChrome(<BrowserContextMenu />, chrome)
    expect(screen.queryByRole('menuitem', { name: 'Add to dictionary' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'the' })).toBeNull()
  })
})
