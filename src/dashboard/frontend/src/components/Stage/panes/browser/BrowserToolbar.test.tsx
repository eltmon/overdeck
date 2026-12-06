import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserToolbar } from './BrowserToolbar'

// PAN-6038 (WI-15): the toolbar; PAN-6039 (§6.6): it reads the chrome context and holds the slots.

// The omnibox asks for the owner's dev servers; they answer with none here.
beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => new Response('{}'))))
afterEach(() => vi.unstubAllGlobals())

describe('BrowserToolbar', () => {
  it('goes back from Back and disables Forward without forward history', () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserToolbar />, chrome)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(chrome.actions.back).toHaveBeenCalledTimes(1)
    expect((screen.getByRole('button', { name: 'Forward' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('disables Back when the tab has no back history', () => {
    renderWithBrowserChrome(<BrowserToolbar />, fakeBrowserChrome({ snapshot: browserTestSnapshot({ canGoBack: false }) }))
    expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('opens the typed text on Enter, and shows the host until focused', () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserToolbar />, chrome)
    const address = screen.getByRole('combobox', { name: 'Address' }) as HTMLInputElement
    // The host until focused, the full URL while focused.
    expect(address.value).toBe('shop.test')
    fireEvent.focus(address)
    expect(address.value).toBe('https://shop.test/orders')
    fireEvent.change(address, { target: { value: 'localhost:5173' } })
    fireEvent.keyDown(address, { key: 'Enter' })
    expect(chrome.actions.navigate).toHaveBeenCalledWith('localhost:5173')
  })

  it('shows Stop while loading and Reload otherwise', () => {
    const loading = fakeBrowserChrome({ snapshot: browserTestSnapshot({ navStatus: { _tag: 'Loading', url: 'https://a.test/', title: '' } }) })
    const { unmount } = renderWithBrowserChrome(<BrowserToolbar />, loading)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(loading.actions.stop).toHaveBeenCalledTimes(1)
    unmount()
    const loaded = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserToolbar />, loaded)
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(loaded.actions.reload).toHaveBeenCalledTimes(1)
  })

  it('disables the navigation controls for a viewer that does not control the tab', () => {
    renderWithBrowserChrome(<BrowserToolbar />, fakeBrowserChrome({ canOperate: false }))
    for (const name of ['Back', 'Forward', 'Reload']) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true)
    }
    expect((screen.getByRole('combobox', { name: 'Address' }) as HTMLInputElement).disabled).toBe(true)
  })

  it("shows the tab's profile chip for P8b to anchor to", () => {
    const { container } = renderWithBrowserChrome(<BrowserToolbar />, fakeBrowserChrome())
    const chip = container.querySelector('[data-browser-profile-chip]')
    expect(chip?.getAttribute('data-browser-profile-chip')).toBe('default')
    expect(chip?.textContent).toBe('default')
  })

  it('shows the agent badge only when an agent drives the tab (PAN-6042)', () => {
    const { unmount } = renderWithBrowserChrome(<BrowserToolbar />, fakeBrowserChrome({ snapshot: browserTestSnapshot({ agent: null }) }))
    expect(document.querySelector('[data-browser-agent-badge]')).toBeNull()
    unmount()
    renderWithBrowserChrome(
      <BrowserToolbar />,
      fakeBrowserChrome({ snapshot: browserTestSnapshot({ agent: { id: 'agent-acme-42', label: 'ACME-42 · work' } }) }),
    )
    expect(screen.getByText('ACME-42 · work').getAttribute('title')).toBe('ACME-42 · work is driving this tab')
  })
})
