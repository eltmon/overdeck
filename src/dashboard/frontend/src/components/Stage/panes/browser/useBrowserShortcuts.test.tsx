import { fireEvent, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome, type FakeBrowserChrome } from '../../../../test-utils/browserChrome'
import { installShortcutListener, resetShortcutsForTests } from '../../../../lib/shortcuts/registry'
import { usePanesStore } from '../../../../lib/panesStore'
import { useStageShortcuts } from '../../useStageShortcuts'
import { useBrowserShortcuts } from './useBrowserShortcuts'

const DECK = 'browser-shortcut-deck'
let chrome: FakeBrowserChrome

function Host() {
  useEffect(() => installShortcutListener(), [])
  useStageShortcuts(DECK)
  useBrowserShortcuts(chrome)
  return (
    <>
      <div data-browser-pane={chrome.paneId}><button type="button">Inside browser</button></div>
      <button type="button">Outside browser</button>
    </>
  )
}

const pressCtrlAlt = (name: string, key: string) =>
  fireEvent.keyDown(screen.getByRole('button', { name }), { key, ctrlKey: true, altKey: true })

beforeEach(() => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().addPane(DECK, {
    paneType: 'browser',
    label: 'Browser',
    browserOwner: { kind: 'issue', issueId: 'PAN-6039' },
  })
  chrome = fakeBrowserChrome({ deckKey: DECK, paneId: 'browser-pane', tabId: 'tab-7' })
})

afterEach(() => {
  resetShortcutsForTests()
  vi.restoreAllMocks()
})

describe('useBrowserShortcuts', () => {
  it('closes the browser tab instead of the Stage pane when focus is inside', () => {
    render(<Host />)
    pressCtrlAlt('Inside browser', 'w')

    expect(chrome.actions.closeTab).toHaveBeenCalledWith('tab-7')
    expect(usePanesStore.getState().panesByWorkspace[DECK]).toHaveLength(2)
  })

  it('leaves Ctrl+Alt+W to Stage when focus is outside the browser pane', () => {
    render(<Host />)
    pressCtrlAlt('Outside browser', 'w')

    expect(chrome.actions.closeTab).not.toHaveBeenCalled()
    expect(usePanesStore.getState().panesByWorkspace[DECK]).toHaveLength(1)
  })

  it('opens a new browser tab for Ctrl+Alt+N inside the pane', () => {
    render(<Host />)
    pressCtrlAlt('Inside browser', 'n')
    expect(chrome.actions.newTab).toHaveBeenCalledOnce()
  })

  it('sends extensionCommand for an extension shortcut pressed inside the pane (PAN-6048 D-23)', () => {
    chrome = fakeBrowserChrome({
      deckKey: DECK,
      paneId: 'browser-pane',
      tabId: 'tab-7',
      extensionToolbar: {
        state: 'loaded',
        message: null,
        items: [
          {
            extensionId: 'cjpalhdlnbpafiamejdnhcphjbkeiagm',
            name: 'Blocker',
            iconUrl: null,
            title: 'Blocker',
            badgeText: '',
            badgeColor: null,
            enabled: true,
            hasPopup: true,
            pinned: false,
            sidePanel: false,
            options: false,
            commands: [{ name: 'toggle', shortcut: 'Ctrl+Shift+Y', description: 'Toggle' }],
          },
        ],
      },
    })
    render(<Host />)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Inside browser' }), { key: 'Y', code: 'KeyY', ctrlKey: true, shiftKey: true })
    expect(chrome.send).toHaveBeenCalledWith({ type: 'extensionCommand', extensionId: 'cjpalhdlnbpafiamejdnhcphjbkeiagm', command: 'toggle' })
  })
})

describe('desktop app shortcuts (PAN-6050 WI-14, D-14)', () => {
  const pressCtrl = (name: string, key: string) => fireEvent.keyDown(screen.getByRole('button', { name }), { key, ctrlKey: true })

  it('does not bind Ctrl+T outside the desktop app (ac5)', () => {
    render(<Host />)
    pressCtrl('Inside browser', 't')
    expect(chrome.actions.newTab).not.toHaveBeenCalled()
  })

  it('opens a new tab for Ctrl+T in the desktop app and publishes the forwarded shortcuts (ac5)', () => {
    let menuListener: ((action: string) => void) | null = null
    const setForwardedShortcuts = vi.fn()
    const browser = { onCreateTab: () => () => {}, onCloseTab: () => () => {}, onPointer: () => () => {}, onViewerSize: () => () => {}, onPainting: () => () => {}, reportHostReady: () => {}, registerGuest: () => {}, reportShown: () => {}, setForwardedShortcuts }
    vi.stubGlobal('overdeckBridge', {
      isDesktopApp: () => true,
      browser,
      onMenuAction: (listener: (action: string) => void) => {
        menuListener = listener
        return () => undefined
      },
    })
    render(<Host />)
    pressCtrl('Inside browser', 't')
    expect(chrome.actions.newTab).toHaveBeenCalledOnce()
    expect(setForwardedShortcuts).toHaveBeenCalledWith(expect.arrayContaining([{ id: 'focus-address', key: 'l', mod: true, shift: false, alt: false }]))

    // A focused guest of this pane's tab forwards Ctrl+L back as a menu action.
    const webview = document.createElement('webview')
    webview.setAttribute('data-native-tab', 'tab-7')
    webview.tabIndex = 0
    document.body.appendChild(webview)
    webview.focus()
    menuListener!('browser-shortcut:focus-address')
    expect(chrome.actions.focusOmnibox).toHaveBeenCalledOnce()
    webview.remove()
    menuListener!('browser-shortcut:focus-address')
    expect(chrome.actions.focusOmnibox).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()
  })
})
