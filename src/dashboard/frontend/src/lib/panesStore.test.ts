import { subscribePaneNavigation, withDeckHistoryMode } from './deckHistory'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  usePanesStore,
  closeConversationPanes,
  selectPanesForWorkspace,
  selectActivePaneId,
  selectActivePane,
  flushPanesPersistence,
  readStoredPane,
  type WorkspacePane,
} from './panesStore'

const WS = 'PAN-1549'
const WS2 = 'PAN-2000'

function panes(ws = WS): WorkspacePane[] {
  return selectPanesForWorkspace(ws)(usePanesStore.getState())
}
function activeId(ws = WS): string | null {
  return selectActivePaneId(ws)(usePanesStore.getState())
}

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
})

describe('ensureHome', () => {
  it('synthesizes a permanent HOME pane when no panes exist (ac1)', () => {
    usePanesStore.getState().ensureHome(WS)
    const p = panes()
    expect(p).toHaveLength(1)
    expect(p[0].paneType).toBe('home')
    expect(p[0].isPermanent).toBe(true)
    expect(activeId()).toBe(p[0].paneId)
  })

  it('is idempotent — repeated calls do not add HOME panes', () => {
    const ensure = usePanesStore.getState().ensureHome
    ensure(WS)
    const firstId = panes()[0].paneId
    ensure(WS)
    ensure(WS)
    expect(panes()).toHaveLength(1)
    expect(panes()[0].paneId).toBe(firstId)
  })
})

describe('addPane / setActivePane', () => {
  beforeEach(() => usePanesStore.getState().ensureHome(WS))

  it('adds a pane and makes it active', () => {
    const id = usePanesStore.getState().addPane(WS, { paneType: 'terminal', label: 'Terminal' })
    expect(panes()).toHaveLength(2)
    expect(activeId()).toBe(id)
    expect(panes()[1].paneType).toBe('terminal')
    expect(typeof panes()[1].createdAt).toBe('number')
  })

  it('switches the active pane back to HOME', () => {
    const homeId = panes()[0].paneId
    usePanesStore.getState().addPane(WS, { paneType: 'plan', label: 'Plan' })
    usePanesStore.getState().setActivePane(WS, homeId)
    expect(activeId()).toBe(homeId)
  })

  it('ignores setActivePane for an unknown pane id', () => {
    const before = activeId()
    usePanesStore.getState().setActivePane(WS, 'does-not-exist')
    expect(activeId()).toBe(before)
  })
})

describe('closePane (ac2)', () => {
  beforeEach(() => usePanesStore.getState().ensureHome(WS))

  it('refuses to close the HOME pane', () => {
    const homeId = panes()[0].paneId
    usePanesStore.getState().closePane(WS, homeId)
    expect(panes()).toHaveLength(1)
    expect(panes()[0].paneId).toBe(homeId)
  })

  it('closes a non-HOME pane', () => {
    const id = usePanesStore.getState().addPane(WS, { paneType: 'docs', label: 'Docs' })
    usePanesStore.getState().closePane(WS, id)
    expect(panes()).toHaveLength(1)
    expect(panes().some((p) => p.paneId === id)).toBe(false)
  })

  it('falls active back to HOME when the active pane is closed', () => {
    const homeId = panes()[0].paneId
    const id = usePanesStore.getState().addPane(WS, { paneType: 'commits', label: 'Commits' })
    expect(activeId()).toBe(id)
    usePanesStore.getState().closePane(WS, id)
    expect(activeId()).toBe(homeId)
  })

  it('keeps active pointing at a surviving pane when a different pane is closed', () => {
    const a = usePanesStore.getState().addPane(WS, { paneType: 'docs', label: 'A' })
    const b = usePanesStore.getState().addPane(WS, { paneType: 'plan', label: 'B' })
    usePanesStore.getState().setActivePane(WS, a)
    usePanesStore.getState().closePane(WS, b)
    expect(activeId()).toBe(a)
  })
})

describe('updatePane', () => {
  beforeEach(() => usePanesStore.getState().ensureHome(WS))

  it('patches fields without changing paneId', () => {
    const id = usePanesStore.getState().addPane(WS, {
      paneType: 'agent',
      label: 'Agent',
      isRunning: false,
    })
    usePanesStore.getState().updatePane(WS, id, { isRunning: true, viewMode: 'terminal' })
    const pane = panes().find((p) => p.paneId === id)!
    expect(pane.isRunning).toBe(true)
    expect(pane.viewMode).toBe('terminal')
    expect(pane.paneId).toBe(id)
  })
})

describe('per-workspace isolation', () => {
  it('keeps panes separate across workspaces', () => {
    const store = usePanesStore.getState()
    store.ensureHome(WS)
    store.ensureHome(WS2)
    store.addPane(WS, { paneType: 'terminal', label: 'T' })
    expect(panes(WS)).toHaveLength(2)
    expect(panes(WS2)).toHaveLength(1)
  })

  it('evicts least-recently-used workspaces from memory beyond the cap', () => {
    const store = usePanesStore.getState()
    // Visit far more than the 50-workspace cap; the earliest must be evicted.
    for (let i = 0; i < 60; i++) store.ensureHome(`WS-${i}`)
    const state = usePanesStore.getState()
    const live = Object.keys(state.panesByWorkspace).length
    expect(live).toBeLessThanOrEqual(50)
    // Oldest evicted from memory; most-recent retained.
    expect(state.panesByWorkspace['WS-0']).toBeUndefined()
    expect(state.panesByWorkspace['WS-59']).toBeDefined()
  })
})

describe('localStorage persistence (ac3)', () => {
  it('round-trips panes + activePaneId keyed by workspaceId', () => {
    const store = usePanesStore.getState()
    store.ensureHome(WS)
    const id = store.addPane(WS, { paneType: 'plan', label: 'Plan' })
    flushPanesPersistence() // persistence is debounced/async

    // Storage written under the right keys.
    expect(localStorage.getItem(`pan-active-pane:${WS}`)).toBe(id)
    const stored = JSON.parse(localStorage.getItem(`pan-panes:${WS}`)!)
    expect(stored).toHaveLength(2)

    // Fresh in-memory state, then rehydrate from storage.
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
    usePanesStore.getState().ensureHome(WS)
    expect(panes()).toHaveLength(2)
    expect(activeId()).toBe(id)
    expect(panes()[1].paneType).toBe('plan')
  })

  it('degrades to HOME-only when storage is corrupt', () => {
    localStorage.setItem(`pan-panes:${WS}`, '{not valid json')
    usePanesStore.getState().ensureHome(WS)
    expect(panes()).toHaveLength(1)
    expect(panes()[0].paneType).toBe('home')
  })

  it('degrades to HOME-only when stored value is not an array', () => {
    localStorage.setItem(`pan-panes:${WS}`, JSON.stringify({ foo: 'bar' }))
    usePanesStore.getState().ensureHome(WS)
    expect(panes()).toHaveLength(1)
    expect(panes()[0].paneType).toBe('home')
  })

  it('drops invalid pane entries and guarantees a single HOME on hydrate', () => {
    localStorage.setItem(
      `pan-panes:${WS}`,
      JSON.stringify([
        { paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true },
        { paneType: 'terminal' }, // invalid — missing required fields
        { paneId: 't', paneType: 'terminal', label: 'T', createdAt: 2 },
      ]),
    )
    usePanesStore.getState().ensureHome(WS)
    const p = panes()
    expect(p).toHaveLength(2)
    expect(p[0].paneType).toBe('home')
    expect(p.filter((x) => x.paneType === 'home')).toHaveLength(1)
  })

  it('repairs a stored active id that points at a missing pane (falls to HOME)', () => {
    localStorage.setItem(
      `pan-panes:${WS}`,
      JSON.stringify([
        { paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true },
      ]),
    )
    localStorage.setItem(`pan-active-pane:${WS}`, 'ghost')
    usePanesStore.getState().ensureHome(WS)
    expect(activeId()).toBe('h')
  })
})

describe('readStoredPane (PAN-6387)', () => {
  it('readStoredPane returns a stored pane and null for a missing one', () => {
    localStorage.setItem(
      'pan-panes:proj',
      JSON.stringify([
        { paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true },
        { paneId: 'p1', paneType: 'code', label: 'a.md', createdAt: 2, explorerPath: 'a.md' },
      ]),
    )
    expect(readStoredPane('proj', 'p1')).toMatchObject({ paneId: 'p1', paneType: 'code', explorerPath: 'a.md' })
    expect(readStoredPane('proj', 'nope')).toBeNull()
    expect(readStoredPane('missing-deck', 'p1')).toBeNull()
  })

  it('leaves the deck out of the store', () => {
    localStorage.setItem(
      'pan-panes:proj',
      JSON.stringify([{ paneId: 'p1', paneType: 'code', label: 'a.md', createdAt: 2 }]),
    )
    readStoredPane('proj', 'p1')
    expect('proj' in usePanesStore.getState().panesByWorkspace).toBe(false)
  })
})

describe('selectActivePane', () => {
  it('returns the active pane object', () => {
    usePanesStore.getState().ensureHome(WS)
    const id = usePanesStore.getState().addPane(WS, { paneType: 'docs', label: 'Docs' })
    const active = selectActivePane(WS)(usePanesStore.getState())
    expect(active?.paneId).toBe(id)
    expect(active?.paneType).toBe('docs')
  })

  it('returns null before ensureHome runs', () => {
    expect(selectActivePane('never-seen')(usePanesStore.getState())).toBeNull()
  })
})

describe('closeConversationPanes (archived conversations must not leave tabs)', () => {
  it('closes agent panes bound to the conversation across hydrated workspaces', () => {
    const store = usePanesStore.getState()
    store.ensureHome(WS)
    store.ensureHome(WS2)
    const keep = store.addPane(WS, { paneType: 'agent', label: 'Other', conversationId: 'conv-other' })
    store.addPane(WS, { paneType: 'agent', label: 'Archived', conversationId: 'conv-archived' })
    store.addPane(WS2, { paneType: 'agent', label: 'Archived', conversationId: 'conv-archived' })

    closeConversationPanes('conv-archived')

    expect(panes(WS).some((p) => p.conversationId === 'conv-archived')).toBe(false)
    expect(panes(WS2).some((p) => p.conversationId === 'conv-archived')).toBe(false)
    expect(panes(WS).some((p) => p.paneId === keep)).toBe(true)
  })

  it('sweeps persisted panes of workspaces not hydrated this session', () => {
    localStorage.setItem(
      'pan-panes:cold-workspace',
      JSON.stringify([
        { paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true },
        { paneId: 'a', paneType: 'agent', label: 'Archived', createdAt: 2, conversationId: 'conv-archived' },
        { paneId: 'b', paneType: 'agent', label: 'Other', createdAt: 3, conversationId: 'conv-other' },
      ]),
    )

    closeConversationPanes('conv-archived')

    const persisted = JSON.parse(localStorage.getItem('pan-panes:cold-workspace') ?? '[]') as WorkspacePane[]
    expect(persisted.map((p) => p.paneId)).toEqual(['h', 'b'])
  })

  it('clears citeConversationName from a hydrated editor pane targeting the archived conversation, but keeps the pane open', () => {
    const store = usePanesStore.getState()
    store.ensureHome(WS)
    const editorId = store.addPane(WS, {
      paneType: 'editor',
      label: 'a.md',
      editorFilePath: '/repo/a.md',
      citeConversationName: 'conv-archived',
    })

    closeConversationPanes('conv-archived')

    const editor = panes(WS).find((p) => p.paneId === editorId)
    expect(editor).toBeDefined()
    expect(editor?.citeConversationName).toBeUndefined()
  })

  it('leaves an editor pane targeting a different conversation untouched', () => {
    const store = usePanesStore.getState()
    store.ensureHome(WS)
    const editorId = store.addPane(WS, {
      paneType: 'editor',
      label: 'a.md',
      editorFilePath: '/repo/a.md',
      citeConversationName: 'conv-other',
    })

    closeConversationPanes('conv-archived')

    const editor = panes(WS).find((p) => p.paneId === editorId)
    expect(editor?.citeConversationName).toBe('conv-other')
  })

  it('rewrites a cold persisted editor pane without citeConversationName, keeping the pane', () => {
    localStorage.setItem(
      'pan-panes:cold-workspace',
      JSON.stringify([
        { paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true },
        {
          paneId: 'e',
          paneType: 'editor',
          label: 'a.md',
          createdAt: 2,
          editorFilePath: '/repo/a.md',
          citeConversationName: 'conv-archived',
        },
      ]),
    )

    closeConversationPanes('conv-archived')

    const persisted = JSON.parse(localStorage.getItem('pan-panes:cold-workspace') ?? '[]') as WorkspacePane[]
    expect(persisted.map((p) => p.paneId)).toEqual(['h', 'e'])
    const editor = persisted.find((p) => p.paneId === 'e')
    expect(editor).not.toHaveProperty('citeConversationName')
  })
})

describe('browser panes (PAN-6039 §6.6, D-18)', () => {
  const browser = (spec: Partial<WorkspacePane>) =>
    usePanesStore.getState().addPane(WS, { paneType: 'browser', label: 'Browser', ...spec })

  it("adds a second pane for a pinned tab instead of focusing the owner's pane", () => {
    const owner = { kind: 'conversation', name: 'conv-a' } as const
    const first = browser({ browserOwner: owner })
    const pinned = browser({ browserOwner: owner, browserTabId: 'tab-2', browserPinnedTab: true })
    expect(pinned).not.toBe(first)
    // Opening the owner's browser again still focuses its one unpinned pane.
    expect(browser({ browserOwner: owner })).toBe(first)
    expect(panes().filter((pane) => pane.paneType === 'browser')).toHaveLength(2)
  })

  it('names a new floating pane\'s tab group after the pane, and keeps a group it was given', () => {
    const plain = browser({})
    const floating = browser({ browserOwner: { kind: 'floating' } })
    const grouped = browser({ browserOwner: { kind: 'floating', group: 'other-pane' } })
    const owners = Object.fromEntries(panes().map((pane) => [pane.paneId, pane.browserOwner]))
    expect(owners[plain]).toEqual({ kind: 'floating', group: plain })
    expect(owners[floating]).toEqual({ kind: 'floating', group: floating })
    expect(owners[grouped]).toEqual({ kind: 'floating', group: 'other-pane' })
  })
})


describe('pane navigation notifications', () => {
  it('publishes final state once for add plus focus, with silent hydration and metadata', () => {
    const events = vi.fn(() => expect(activeId()).toBe(panes().at(-1)?.paneId))
    const stop = subscribePaneNavigation(events)
    try {
      const store = usePanesStore.getState()
      store.ensureHome(WS)
      expect(events).not.toHaveBeenCalled()
      const paneId = store.addPane(WS, { paneType: 'agent', conversationId: 'A', label: 'A' })
      store.setActivePane(WS, paneId)
      store.addPane(WS, { paneType: 'agent', conversationId: 'A', label: 'A' })
      store.updatePane(WS, paneId, { label: 'new title', browserTabId: 'tab-1' })
      expect(events).toHaveBeenCalledTimes(1)
      expect(events).toHaveBeenCalledWith(expect.objectContaining({ mode: 'push', pane: expect.objectContaining({ paneId }) }))
    } finally { stop() }
  })

  it('marks restoration and close fallback without a user push', () => {
    const events = vi.fn()
    const stop = subscribePaneNavigation(events)
    try {
      const store = usePanesStore.getState()
      store.ensureHome(WS)
      const id = withDeckHistoryMode('restore', () => store.addPane(WS, { paneType: 'agent', conversationId: 'B', label: 'B' }))
      expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'restore' }))
      store.closePane(WS, id)
      expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'replace', pane: expect.objectContaining({ paneType: 'home' }) }))
    } finally { stop() }
  })
})
