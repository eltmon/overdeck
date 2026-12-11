import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { toastFn } = vi.hoisted(() => ({ toastFn: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastFn }))
vi.mock('../wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf-test' })),
}))

import { browserOwnerOfRoot, isBrowserDocumentPath, openBrowserDocument } from '../browserDocuments'
import { usePanesStore } from '../panesStore'

// PAN-6052 (P16) WI-B5: the explorer's Open in browser. fetch is stubbed.

const DECK = 'deck-1'
let calls: Array<{ url: string; method: string; body: unknown }>
let answer: { status: number; body: unknown }

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  calls = []
  answer = { status: 201, body: { tabId: 'tab-9' } }
  toastFn.mockClear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null })
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const owner = { kind: 'issue', issueId: 'PAN-1' } as const

describe('openBrowserDocument', () => {
  it("opens { owner, document } and shows the tab in the owner's pane", async () => {
    const paneId = usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', browserOwner: owner })
    const deck = { deckKey: DECK, openBrowserBeside: vi.fn(() => 'unused'), revealPane: vi.fn() }
    await openBrowserDocument({ owner, document: { root: 'issue:PAN-1', path: 'docs/a.html' }, deck })
    expect(calls).toEqual([{ url: '/api/browser/tabs', method: 'POST', body: { owner, document: { root: 'issue:PAN-1', path: 'docs/a.html' } } }])
    const pane = usePanesStore.getState().panesByWorkspace[DECK]?.find((candidate) => candidate.paneId === paneId)
    expect(pane?.browserTabId).toBe('tab-9')
    expect(deck.openBrowserBeside).not.toHaveBeenCalled()
    expect(deck.revealPane).toHaveBeenCalledWith(paneId)
  })

  it('opens a browser pane beside when the owner has none', async () => {
    const deck = {
      deckKey: DECK,
      openBrowserBeside: vi.fn(() => usePanesStore.getState().addPane(DECK, { paneType: 'browser', label: 'Browser', browserOwner: owner })),
    }
    await openBrowserDocument({ owner, document: { root: 'issue:PAN-1', path: 'a.pdf' }, deck })
    expect(deck.openBrowserBeside).toHaveBeenCalledWith({ owner })
    expect(usePanesStore.getState().panesByWorkspace[DECK]?.find((pane) => pane.paneType === 'browser')?.browserTabId).toBe('tab-9')
  })

  it("toasts the route's message on a refusal", async () => {
    answer = { status: 403, body: { error: 'document_outside_projects', message: 'Overdeck opens files inside your registered projects only.' } }
    await openBrowserDocument({ owner, document: { root: 'issue:PAN-1', path: 'a.html' }, deck: null })
    expect(toastFn).toHaveBeenCalledWith('Overdeck opens files inside your registered projects only.')
  })
})

describe('helpers', () => {
  it('knows document paths and root owners', () => {
    expect(['a.html', 'A.HTM', 'b.pdf', 'c.svg'].every(isBrowserDocumentPath)).toBe(true)
    expect(isBrowserDocumentPath('a.ts')).toBe(false)
    expect(browserOwnerOfRoot('issue:PAN-1')).toEqual({ kind: 'issue', issueId: 'PAN-1' })
    expect(browserOwnerOfRoot('project:overdeck')).toEqual({ kind: 'floating' })
  })
})
