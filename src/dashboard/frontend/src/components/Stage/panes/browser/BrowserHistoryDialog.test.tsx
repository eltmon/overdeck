import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserHistoryDialog, historyGroup } from './BrowserHistoryDialog'

// PAN-6039 (WI-27, FR-3): the history sheet.

const confirm = vi.fn(async () => true)
vi.mock('../../../DialogProvider', () => ({ useConfirm: () => confirm }))
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))

const DAY = 86_400_000
const entry = (id: string, title: string, agoMs: number) => ({
  entryId: id,
  url: `https://${id}.test/`,
  title,
  projectKey: 'overdeck',
  profileId: 'default',
  visitCount: 1,
  lastVisitedAt: new Date(Date.now() - agoMs).toISOString(),
  favicon: null,
})

const closedTab = (id: string, title: string) => ({
  closedTabId: id,
  url: `https://${id}.test/report`,
  title,
  profileId: 'work',
  closedAt: new Date(Date.now() - 3 * DAY).toISOString(),
  executionHost: { kind: 'linked', environmentId: 'env-1', label: 'Desk' },
})

let closedTabs: Array<ReturnType<typeof closedTab>>
let calls: Array<{ readonly url: string; readonly method: string; readonly body: unknown }>

beforeEach(() => {
  calls = []
  closedTabs = []
  confirm.mockClear()
  const today = entry('today', 'Today page', 0)
  const old = entry('old', 'Old page', 2 * DAY)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (method === 'GET' && url.startsWith('/api/browser/closed-tabs')) return new Response(JSON.stringify({ tabs: closedTabs }))
      if (method === 'DELETE' && url.startsWith('/api/browser/closed-tabs/')) {
        closedTabs = closedTabs.filter((tab) => !url.endsWith(tab.closedTabId))
        return new Response(JSON.stringify({ removed: true }))
      }
      if (method === 'GET') return new Response(JSON.stringify({ entries: [today, old], nextCursor: null }))
      if (method === 'DELETE' && url === '/api/browser/history') return new Response(JSON.stringify({ removed: 2 }))
      if (method === 'DELETE') return new Response(JSON.stringify({ entry: today }))
      return new Response(JSON.stringify({ entry: today }), { status: 201 })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('BrowserHistoryDialog', () => {
  it('groups visits by day', async () => {
    renderWithBrowserChrome(<BrowserHistoryDialog />, fakeBrowserChrome(), client())
    const todayGroup = await screen.findByRole('group', { name: 'Today' })
    expect(within(todayGroup).getByText('Today page')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Earlier' })).getByText('Old page')).toBeTruthy()
    const now = new Date(2026, 11, 5, 12)
    expect(historyGroup(new Date(2026, 11, 4, 23).toISOString(), now)).toBe('Yesterday')
  })

  it('removes a row and puts it back with Undo', async () => {
    renderWithBrowserChrome(<BrowserHistoryDialog />, fakeBrowserChrome(), client())
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Today page' }))
    expect(screen.queryByText('Today page')).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(calls.find((call) => call.method === 'POST')).toMatchObject({ url: '/api/browser/history', body: { entryId: 'today' } }))
  })

  it('clears history after confirming, and the list empties', async () => {
    renderWithBrowserChrome(<BrowserHistoryDialog />, fakeBrowserChrome(), client())
    await screen.findByText('Today page')
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }))
    await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ url: '/api/browser/history', method: 'DELETE' })))
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }))
    await waitFor(() => expect(screen.queryByText('Today page')).toBeNull())
    expect(screen.getByText('No browser history yet.')).toBeTruthy()
  })

  it('opens a row in the tab and closes the sheet', async () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserHistoryDialog />, chrome, client())
    fireEvent.click(await screen.findByText('Old page'))
    expect(chrome.actions.navigate).toHaveBeenCalledWith('https://old.test/')
    expect(chrome.actions.openPanel).toHaveBeenCalledWith(null)
  })

  describe('the tabs that Overdeck closed (PAN-7711)', () => {
    const section = () => screen.findByRole('group', { name: 'Tabs that Overdeck closed' })

    it("lists the owner's closed tabs above the days, and asks for that owner only", async () => {
      closedTabs = [closedTab('one', 'Report one')]
      renderWithBrowserChrome(<BrowserHistoryDialog />, fakeBrowserChrome({ owner: { kind: 'conversation', name: 'conv a' } }), client())
      expect(within(await section()).getByText('Report one')).toBeTruthy()
      expect(within(await section()).getByText('3d ago')).toBeTruthy()
      const today = await screen.findByRole('group', { name: 'Today' })
      expect((await section()).compareDocumentPosition(today) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(calls.filter((call) => call.url.includes('closed-tabs')).map((call) => call.url)).toEqual(['/api/browser/closed-tabs?conversation=conv%20a'])
    })

    it('shows no section without closed tabs, and asks nothing for a floating pane', async () => {
      const { unmount } = renderWithBrowserChrome(<BrowserHistoryDialog />, fakeBrowserChrome(), client())
      await screen.findByText('Today page')
      expect(screen.queryByText('Tabs that Overdeck closed')).toBeNull()
      unmount()
      calls = []
      renderWithBrowserChrome(<BrowserHistoryDialog />, fakeBrowserChrome({ owner: { kind: 'floating', group: 'g' } }), client())
      await screen.findByText('Today page')
      expect(calls.some((call) => call.url.includes('closed-tabs'))).toBe(false)
    })

    it('reopens a tab in its profile and on its machine, and drops the row only once the tab is open', async () => {
      closedTabs = [closedTab('one', 'Report one')]
      const chrome = fakeBrowserChrome()
      renderWithBrowserChrome(<BrowserHistoryDialog />, chrome, client())
      fireEvent.click(within(await section()).getByText('Report one'))
      expect(chrome.actions.newTab).toHaveBeenCalledWith('https://one.test/report', {
        profileId: 'work', executionHost: { kind: 'linked', environmentId: 'env-1', label: 'Desk' }, onOpened: expect.any(Function),
      })
      expect(chrome.actions.openPanel).toHaveBeenCalledWith(null)
      expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
      chrome.actions.newTab.mock.calls[0]![1]!.onOpened!()
      await waitFor(() => expect(screen.queryByText('Report one')).toBeNull())
      expect(calls).toContainEqual(expect.objectContaining({ method: 'DELETE', url: '/api/browser/closed-tabs/one' }))
    })

    it('removes a row, and searches in address and title', async () => {
      closedTabs = [closedTab('one', 'Report one'), closedTab('two', 'Other')]
      renderWithBrowserChrome(<BrowserHistoryDialog />, fakeBrowserChrome(), client())
      await section()
      fireEvent.change(screen.getByRole('textbox', { name: 'Search history' }), { target: { value: 'TWO.test' } })
      await waitFor(() => expect(screen.queryByText('Report one')).toBeNull())
      fireEvent.click(screen.getByRole('button', { name: 'Remove Other' }))
      await waitFor(() => expect(screen.queryByText('Tabs that Overdeck closed')).toBeNull())
    })
  })
})
