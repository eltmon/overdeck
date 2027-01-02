import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserTabStrip, MUTE_NOTE, tabLabel } from './BrowserTabStrip'

// PAN-6039 (WI-19, FR-1, FR-18): the in-pane tab strip.

const shown = browserTestSnapshot({ tabId: 'tab-1' })
const loading = browserTestSnapshot({ tabId: 'tab-2', navStatus: { _tag: 'Loading', url: 'https://b.test/', title: '' } })

describe('BrowserTabStrip', () => {
  it('shows every owner tab with a spinner on the loading one', () => {
    renderWithBrowserChrome(<BrowserTabStrip />, fakeBrowserChrome({ snapshot: shown, ownerTabs: [shown, loading] }))
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(2)
    expect(within(tabs[0]!).queryByLabelText('Loading')).toBeNull()
    expect(within(tabs[1]!).getByLabelText('Loading')).toBeTruthy()
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
  })

  it('the tab list owns the tabs, each beside its close button (PAN-8429)', () => {
    const chrome = fakeBrowserChrome({ snapshot: shown, ownerTabs: [shown, loading] })
    renderWithBrowserChrome(<BrowserTabStrip />, chrome)
    const list = screen.getByRole('tablist', { name: 'Browser tabs' })
    const tabs = screen.getAllByRole('tab')
    expect(list.getAttribute('aria-owns')!.split(' ')).toEqual(tabs.map((tab) => tab.id))
    expect(list.childElementCount).toBe(0)
    for (const tab of tabs) expect(tab.querySelector('button')).toBeNull()
    expect(screen.getByRole('button', { name: 'Close b.test' }).parentElement).toBe(tabs[1]!.parentElement)
    expect(tabs.map((tab) => tab.getAttribute('tabindex'))).toEqual(['0', '-1'])
    fireEvent.keyDown(tabs[1]!, { key: 'Enter' })
    expect(chrome.actions.activateTab).toHaveBeenCalledExactlyOnceWith('tab-2')
  })

  it('names a tab by its title, else its host, else New tab', () => {
    expect(tabLabel(shown)).toBe('Orders')
    expect(tabLabel(loading)).toBe('b.test')
    expect(tabLabel(browserTestSnapshot({ navStatus: { _tag: 'Idle' } }))).toBe('New tab')
  })

  it('mutes from the tab menu, explaining that streamed tabs play no sound', async () => {
    const chrome = fakeBrowserChrome({ snapshot: shown, ownerTabs: [shown, loading] })
    renderWithBrowserChrome(<BrowserTabStrip />, chrome)
    fireEvent.contextMenu(screen.getAllByRole('tab')[1]!)
    const mute = await screen.findByRole('menuitem', { name: 'Mute tab' })
    expect(mute.getAttribute('title')).toBe(MUTE_NOTE)
    fireEvent.click(mute)
    expect(chrome.actions.setMuted).toHaveBeenCalledWith('tab-2', true)
  })

  it('opens a new tab from +, closes on middle-click and activates on click', () => {
    const chrome = fakeBrowserChrome({ snapshot: shown, ownerTabs: [shown, loading] })
    renderWithBrowserChrome(<BrowserTabStrip />, chrome)
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
    expect(chrome.actions.newTab).toHaveBeenCalledTimes(1)
    const second = screen.getAllByRole('tab')[1]!
    fireEvent(second, new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(chrome.actions.closeTab).toHaveBeenCalledWith('tab-2')
    fireEvent.click(second)
    expect(chrome.actions.activateTab).toHaveBeenCalledWith('tab-2')
  })

  it('shows a blue agent dot on the shown tab while an agent controls it, and the mute state', () => {
    const muted = browserTestSnapshot({ tabId: 'tab-1', muted: true })
    renderWithBrowserChrome(
      <BrowserTabStrip />,
      fakeBrowserChrome({
        snapshot: muted,
        ownerTabs: [muted],
        control: { type: 'control', canOperate: true, controller: 'agent', agent: { id: 'a', label: 'Agent' }, generation: 1, dialog: null },
      }),
    )
    expect(screen.getByLabelText('An agent controls this tab')).toBeTruthy()
    expect(screen.getByLabelText('Muted')).toBeTruthy()
  })
})
