import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCommandDeckSelection } from '../lib/commandDeckSelection'
import { resetDeckLayoutStore, useDeckLayoutStore } from '../lib/deckLayoutStore'
import { useCookieImportWizard } from '../lib/cookieImportWizardStore'
import { collectLeafIds } from '../lib/paneLayout'
import { usePanesStore } from '../lib/panesStore'
import { useActiveDock } from './dock/activeDock'
import { useExtensionDialogs } from './Stage/panes/browser/extensions/extensionDialogStore'
import { useBrowserPaletteActions } from './palette-browser-actions'

const mocks = vi.hoisted(() => ({ servers: [{ label: 'web', url: 'http://localhost:5173', port: 5173 }] }))
vi.mock('../lib/browserDevServers', () => ({ useBrowserDevServers: () => ({ servers: mocks.servers, loading: false }) }))

const DECK = 'overdeck'
let conversationPaneId: string

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  resetDeckLayoutStore()
  useCommandDeckSelection.setState({ selectedConversation: 'conv-1', selectedFeature: null })
  conversationPaneId = usePanesStore.getState().addPane(DECK, { paneType: 'agent', label: 'Conversation', conversationId: 'conv-1' })
  useActiveDock.setState({
    current: {
      deckKey: DECK,
      activePaneId: conversationPaneId,
      rootId: 'project:overdeck',
      changedPaths: new Set(),
      openFile: vi.fn(),
      revealFile: vi.fn(),
    },
  })
})

afterEach(() => {
  useActiveDock.setState({ current: null })
  useCommandDeckSelection.setState({ selectedConversation: null, selectedFeature: null })
})

describe('useBrowserPaletteActions', () => {
  it('lists Open browser and the active conversation dev server', () => {
    const { result } = renderHook(() => useBrowserPaletteActions(vi.fn()))
    expect(result.current.map((action) => action.label)).toEqual([
      'Open browser',
      'Open web (:5173)',
      'Import cookies…',
      'Browser captures',
      'Browser extensions',
      'Add browser extension…',
    ])
  })

  it('opens the Web Store add dialog from Add browser extension… (PAN-6048)', () => {
    useExtensionDialogs.getState().close()
    const { result } = renderHook(() => useBrowserPaletteActions(vi.fn()))
    act(() => result.current.find((candidate) => candidate.id === 'browser-add-extension')!.onSelect())
    expect(useExtensionDialogs.getState().addProfileId).toBe('default')
    useExtensionDialogs.getState().close()
  })

  it('opens the cookie-import wizard with no target (PAN-6045)', () => {
    useCookieImportWizard.getState().close()
    const { result } = renderHook(() => useBrowserPaletteActions(vi.fn()))
    const action = result.current.find((candidate) => candidate.id === 'browser-import-cookies')
    expect(action).toMatchObject({ label: 'Import cookies…', group: 'Navigation' })
    act(() => action!.onSelect())
    expect(useCookieImportWizard.getState()).toMatchObject({ isOpen: true, targetProfileId: null })
    useCookieImportWizard.getState().close()
  })

  it('opens Settings at the Captures section (PAN-6052)', () => {
    const { result } = renderHook(() => useBrowserPaletteActions(vi.fn()))
    const action = result.current.find((candidate) => candidate.id === 'browser-captures')
    const heard: string[] = []
    const listener = (event: Event) => heard.push((event as CustomEvent<string>).detail)
    window.addEventListener('overdeck:settings-section', listener)
    act(() => action!.onSelect())
    window.removeEventListener('overdeck:settings-section', listener)
    expect(heard).toEqual(['captures'])
  })

  it('opens a dev server beside the active conversation', () => {
    const onNavigate = vi.fn()
    const { result } = renderHook(() => useBrowserPaletteActions(onNavigate))
    act(() => result.current[1]!.onSelect())

    expect(onNavigate).toHaveBeenCalledWith('command-deck')
    const browser = usePanesStore.getState().panesByWorkspace[DECK].find((pane) => pane.paneType === 'browser')
    expect(browser).toMatchObject({
      browserOwner: { kind: 'conversation', name: 'conv-1' },
      browserInitialUrl: 'http://localhost:5173',
    })
    expect(collectLeafIds(useDeckLayoutStore.getState().getLayout(DECK)!)).toEqual([conversationPaneId, browser?.paneId])
  })
})
