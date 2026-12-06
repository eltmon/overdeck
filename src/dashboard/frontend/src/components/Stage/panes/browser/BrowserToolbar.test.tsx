import type { BrowserTabSnapshot } from '@overdeck/contracts'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { BrowserToolbar, type BrowserToolbarProps } from './BrowserToolbar'

// PAN-6038 (WI-15): the minimal toolbar.

const snapshot = (over: Partial<BrowserTabSnapshot> = {}): BrowserTabSnapshot => ({
  tabId: 'tab-1',
  owner: { kind: 'floating' },
  profileId: 'default',
  navStatus: { _tag: 'Success', url: 'https://shop.test/orders', title: 'Orders' },
  lifecycle: { _tag: 'Live' },
  canGoBack: true,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: null,
  createdAt: 'x',
  updatedAt: 'x',
  ...over,
})

const renderToolbar = (props: Partial<BrowserToolbarProps> = {}) => {
  const handlers = { onHistory: vi.fn(), onReload: vi.fn(), onStop: vi.fn(), onNavigate: vi.fn() }
  render(<BrowserToolbar snapshot={snapshot()} canOperate {...handlers} {...props} />)
  return handlers
}

describe('BrowserToolbar', () => {
  it('sends history -1 from Back and disables it without back history', () => {
    const handlers = renderToolbar()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(handlers.onHistory).toHaveBeenCalledWith(-1)
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled()
  })

  it('disables Back when the tab has no back history', () => {
    renderToolbar({ snapshot: snapshot({ canGoBack: false }) })
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
  })

  it('navigates to the typed URL on Enter and shows the page URL otherwise', () => {
    const handlers = renderToolbar()
    const address = screen.getByRole('textbox', { name: 'Address' })
    expect(address).toHaveValue('https://shop.test/orders')
    fireEvent.change(address, { target: { value: 'localhost:5173' } })
    fireEvent.keyDown(address, { key: 'Enter' })
    expect(handlers.onNavigate).toHaveBeenCalledWith('localhost:5173')
    expect(address).toHaveValue('https://shop.test/orders')
  })

  it('shows Stop while loading and Reload otherwise', () => {
    const handlers = renderToolbar({ snapshot: snapshot({ navStatus: { _tag: 'Loading', url: 'https://shop.test/', title: '' } }) })
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(handlers.onStop).toHaveBeenCalled()
  })

  it('disables every control for a viewer that does not control the tab', () => {
    renderToolbar({ canOperate: false })
    for (const name of ['Back', 'Forward', 'Reload']) expect(screen.getByRole('button', { name })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'Address' })).toBeDisabled()
  })

  it('offers a way back to the opener while it shows a popup', () => {
    const onReturn = vi.fn()
    renderToolbar({ returnTo: { title: 'Orders', onReturn } })
    fireEvent.click(screen.getByRole('button', { name: 'Return to Orders' }))
    expect(onReturn).toHaveBeenCalled()
  })

  it('shows the agent badge only when an agent drives the tab (PAN-6042)', () => {
    renderToolbar({ snapshot: snapshot({ agent: null }) })
    expect(document.querySelector('[data-browser-agent-badge]')).toBeNull()
  })

  it('shows the driving agent after the address', () => {
    renderToolbar({ snapshot: snapshot({ agent: { id: 'agent-acme-42', label: 'ACME-42 · work' } }) })
    expect(screen.getByText('ACME-42 · work').getAttribute('title')).toBe('ACME-42 · work is driving this tab')
  })
})
