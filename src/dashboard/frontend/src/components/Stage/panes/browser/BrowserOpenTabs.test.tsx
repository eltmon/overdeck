import type { BrowserOpenTab } from '@overdeck/contracts'
import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserOpenTabs, BrowserOpenTabsSheet } from './BrowserOpenTabs'

// PAN-7711 (WI-5): the list of all open tabs.

const confirm = vi.fn(async (_options: { title: string; message: string }) => true)
vi.mock('../../../DialogProvider', () => ({ useConfirm: () => confirm }))
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))

const toast = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))

const DAY = 86_400_000
const ago = (days: number) => new Date(Date.now() - days * DAY - 60_000).toISOString()
const tab = (id: string, over: Partial<BrowserOpenTab> = {}): BrowserOpenTab => ({
  tabId: id, url: `https://${id}.test/x`, title: `Title ${id}`, owner: { kind: 'conversation', name: `conv-${id}` }, ownerTitle: `Work ${id}`,
  work: 'finished', finishedAt: ago(3), openedAt: ago(22), loaded: false, hidden: false, use: null, closable: true, ...over,
})

let tabs: BrowserOpenTab[]
let deleteStatus: number
let closed: string[]
/** Ids the server keeps when it closes the tabs of finished work; null: it answers 500. */
let kept: string[] | null
let asked: unknown[]

beforeEach(() => {
  tabs = []
  closed = []
  kept = []
  asked = []
  toast.mockReset()
  deleteStatus = 204
  confirm.mockReset().mockResolvedValue(true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'DELETE') {
        const id = url.split('/').at(-1)!
        closed.push(id)
        if (deleteStatus !== 500) tabs = tabs.filter((item) => item.tabId !== id)
        return new Response(deleteStatus === 204 ? null : '{}', { status: deleteStatus })
      }
      if (init.method === 'POST' && url === '/api/browser/open-tabs/close-finished') {
        const { tabIds } = JSON.parse(String(init.body)) as { tabIds: string[] }
        asked.push(tabIds)
        if (kept === null) return new Response('{}', { status: 500 })
        const stay = kept
        const gone = tabIds.filter((id) => !stay.includes(id))
        tabs = tabs.filter((item) => !gone.includes(item.tabId))
        return new Response(JSON.stringify({ closed: gone, kept: stay }))
      }
      return new Response(JSON.stringify({ maxTabs: 32, tabs }))
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const show = (onClosed?: () => void) => renderWithBrowserChrome(<BrowserOpenTabs {...(onClosed ? { onClosed } : {})} />, fakeBrowserChrome(), client())
const rowTexts = async () => (await screen.findAllByRole('listitem')).map((row) => row.textContent?.replace(/\u00a0/g, ' '))

describe('BrowserOpenTabs', () => {
  it("shows title, owner, state, age and use in the server's order", async () => {
    tabs = [
      tab('a'),
      tab('b', { owner: { kind: 'issue', issueId: 'PAN-2' }, ownerTitle: null, use: 'screen', closable: false }),
      tab('c', { title: '', work: 'unknown', finishedAt: null, closable: false, use: 'agent' }),
      tab('d', { title: '', url: null, owner: { kind: 'floating' }, ownerTitle: null, work: 'open', finishedAt: null, closable: false }),
      tab('e', { ownerTitle: null, finishedAt: null }),
    ]
    show()
    expect(await rowTexts()).toEqual([
      'Title aopened 22d agoWork a · archived 3d ago',
      'Title bopened 22d agoPAN-2 · closed 3d agoOn a screen',
      'c.testopened 22d agoWork c · state not knownAn agent uses it',
      'New tabopened 22d agoNo conversation or issue · open',
      'Title eopened 22d agoconv-e · archived',
    ])
  })

  it('closes a free tab at once, tells its owner, and moves the focus to the next row', async () => {
    tabs = [tab('a'), tab('b')]
    const onClosed = vi.fn()
    show(onClosed)
    fireEvent.click(await screen.findByRole('button', { name: 'Close Title a' }))
    await waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
    expect(closed).toEqual(['a'])
    expect(confirm).not.toHaveBeenCalled()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close Title b' })))
    expect(screen.queryByText('Title a')).toBeNull()
  })

  it('asks before it closes a tab in use, and keeps the tab when the person cancels', async () => {
    tabs = [tab('a', { use: 'typing', closable: false })]
    confirm.mockResolvedValueOnce(false)
    show()
    const button = await screen.findByRole('button', { name: 'Close Title a' })
    fireEvent.click(button)
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Close this tab?', message: 'Unsent text. Closing it loses what is on the page.' })))
    expect(closed).toEqual([])
    fireEvent.click(button)
    await waitFor(() => expect(closed).toEqual(['a']))
  })

  it('counts a tab that is already gone as closed', async () => {
    tabs = [tab('a')]
    deleteStatus = 404
    const onClosed = vi.fn()
    show(onClosed)
    fireEvent.click(await screen.findByRole('button', { name: 'Close Title a' }))
    await waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
  })

  it('says so when a tab could not be closed, and keeps its row', async () => {
    tabs = [tab('a')]
    deleteStatus = 500
    const onClosed = vi.fn()
    show(onClosed)
    fireEvent.click(await screen.findByRole('button', { name: 'Close Title a' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('“Title a” could not be closed.')
    expect(onClosed).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Close Title a' })).toBeTruthy()
  })
})

describe('closing all tabs of finished work', () => {
  const bulk = () => screen.findByRole('button', { name: /of finished work$/ })
  const many = (count: number, over: Partial<BrowserOpenTab> = {}) => Array.from({ length: count }, (_, index) => tab(`${over.use ?? 'free'}-${index}`, over))

  it('closes the free ones with one click and no question', async () => {
    tabs = [...many(16), ...many(2, { use: 'screen', closable: false }), tab('open', { work: 'open', finishedAt: null, closable: false })]
    const onClosed = vi.fn()
    show(onClosed)
    const button = await bulk()
    expect(button.textContent).toBe('Close the 16 tabs of finished work')
    fireEvent.click(button)
    await waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
    expect(asked).toEqual([many(16).map((item) => item.tabId)])
    expect(confirm).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('button', { name: /of finished work$/ })).toBeNull())
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it.each([
    [3, ['free-0', 'free-1'], 'Closed 1 tab. 2 are in use and stay open.'],
    [3, ['free-0'], 'Closed 2 tabs. 1 is in use and stays open.'],
  ])('says how many of %i tabs were kept', async (count, stay, text) => {
    tabs = many(count)
    kept = stay
    show()
    fireEvent.click(await bulk())
    await waitFor(() => expect(toast).toHaveBeenCalledWith(text))
  })

  it('names one tab as one, and does not open another tab when none was closed', async () => {
    tabs = [tab('a')]
    kept = ['a']
    const onClosed = vi.fn()
    show(onClosed)
    const button = await bulk()
    expect(button.textContent).toBe('Close the 1 tab of finished work')
    fireEvent.click(button)
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Closed 0 tabs. 1 is in use and stays open.'))
    expect(onClosed).not.toHaveBeenCalled()
  })

  it('shows no button when there is nothing to close', async () => {
    tabs = many(2, { use: 'agent', closable: false })
    show()
    expect(await screen.findAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /of finished work$/ })).toBeNull()
  })

  it('says so when the server refuses', async () => {
    tabs = many(2)
    kept = null
    show()
    fireEvent.click(await bulk())
    expect(await screen.findByRole('alert')).toHaveTextContent('The tabs of finished work could not be closed.')
    expect(await bulk()).toBeEnabled()
  })
})

describe('BrowserOpenTabsSheet', () => {
  it('shows the list of every owner in a panel that closes', async () => {
    tabs = [tab('a'), tab('b', { owner: { kind: 'issue', issueId: 'PAN-2' } })]
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserOpenTabsSheet />, chrome, client())
    const sheet = screen.getByRole('region', { name: 'Open tabs' })
    expect(await within(sheet).findAllByRole('listitem')).toHaveLength(2)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close open tabs' }))
    expect(chrome.actions.openPanel).toHaveBeenCalledWith(null)
  })
})
