import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: vi.fn() }))

import { toast } from 'sonner'
import { useActiveDock } from '../../components/dock/activeDock'
import { resetDeckLayoutStore, useDeckLayoutStore } from '../deckLayoutStore'
import { usePanesStore, type WorkspacePane } from '../panesStore'
import { revealBrowserTab } from './revealBrowserTab'

// PAN-6042 D-16: a tab an agent opened appears in its owner's browser pane without stealing focus.

const owner = { kind: 'conversation', name: 'c1' } as const
const navigation = { openInDeck: vi.fn() }

const pane = (paneId: string, extra: Partial<WorkspacePane>): WorkspacePane =>
  ({ paneId, paneType: 'home', label: paneId, createdAt: 0, ...extra }) as WorkspacePane

function seed(deckKey: string, panes: WorkspacePane[], active: string) {
  usePanesStore.setState({
    panesByWorkspace: { ...usePanesStore.getState().panesByWorkspace, [deckKey]: panes },
    activePaneByWorkspace: { ...usePanesStore.getState().activePaneByWorkspace, [deckKey]: active },
  })
}

const panesOf = (deckKey: string) => usePanesStore.getState().panesByWorkspace[deckKey] ?? []
const activeOf = (deckKey: string) => usePanesStore.getState().activePaneByWorkspace[deckKey]

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  resetDeckLayoutStore()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  useActiveDock.setState({ current: null })
})

describe('revealBrowserTab', () => {
  it("retargets the owner's existing browser pane and adds no second pane", () => {
    seed('demo', [pane('home', { paneType: 'home' }), pane('agent-c1', { paneType: 'agent', conversationId: 'c1' }), pane('browser-c1', { paneType: 'browser', browserOwner: owner, browserTabId: 'old' })], 'agent-c1')
    const paneId = revealBrowserTab({ tabId: 'tab-new', owner, deckKey: 'demo', label: 'PAN-1 · work' }, navigation, 'demo')
    expect(paneId).toBe('browser-c1')
    expect(panesOf('demo').filter((entry) => entry.paneType === 'browser')).toHaveLength(1)
    expect(panesOf('demo').find((entry) => entry.paneId === 'browser-c1')!.browserTabId).toBe('tab-new')
    expect(activeOf('demo')).toBe('browser-c1')
  })

  it('adds a browser pane beside the conversation pane in the active deck and activates it', () => {
    seed('demo', [pane('home', { paneType: 'home' }), pane('agent-c1', { paneType: 'agent', conversationId: 'c1' })], 'home')
    const paneId = revealBrowserTab({ tabId: 'tab-1', owner, deckKey: null, label: 'PAN-1 · work' }, navigation, 'demo')!
    const added = panesOf('demo').find((entry) => entry.paneId === paneId)!
    expect(added).toMatchObject({ paneType: 'browser', browserOwner: owner, browserTabId: 'tab-1' })
    expect(useDeckLayoutStore.getState().getLayout('demo')).toEqual({ kind: 'split', dir: 'row', a: { kind: 'leaf', paneId: 'agent-c1' }, b: { kind: 'leaf', paneId }, ratio: 0.5 })
    expect(activeOf('demo')).toBe(paneId)
    expect(toast).not.toHaveBeenCalled()
  })

  it('toasts with Show and keeps the deck when the owner deck is not on screen', () => {
    seed('other', [pane('home', { paneType: 'home' }), pane('agent-c1', { paneType: 'agent', conversationId: 'c1' })], 'agent-c1')
    revealBrowserTab({ tabId: 'tab-1', owner, deckKey: 'other', label: 'PAN-1 · work' }, navigation, 'demo')
    expect(navigation.openInDeck).not.toHaveBeenCalled()
    expect(activeOf('other')).toBe('agent-c1')
    expect(toast).toHaveBeenCalledWith('PAN-1 · work opened a browser tab', expect.objectContaining({ action: expect.objectContaining({ label: 'Show' }) }))
    const { action } = (toast as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { action: { onClick: () => void } }
    action.onClick()
    expect(navigation.openInDeck).toHaveBeenCalledWith({ projectKey: 'other' })
    expect(panesOf('other').find(p => p.paneId === activeOf('other'))?.paneType).toBe('browser')
  })

  it('does nothing without a deck', () => {
    expect(revealBrowserTab({ tabId: 'tab-1', owner, deckKey: null, label: 'x' }, navigation, null)).toBeNull()
  })
})
