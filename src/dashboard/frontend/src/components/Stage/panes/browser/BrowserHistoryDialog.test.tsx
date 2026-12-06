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

let calls: Array<{ readonly url: string; readonly method: string; readonly body: unknown }>

beforeEach(() => {
  calls = []
  confirm.mockClear()
  const today = entry('today', 'Today page', 0)
  const old = entry('old', 'Old page', 2 * DAY)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined })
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
})
