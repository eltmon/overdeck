/**
 * PAN-7711: every open browser tab of every conversation and issue (`GET /api/browser/open-tabs`).
 * The list is read again every 15 s while it is on the screen; reading it is not a view of a tab.
 */
import type { BrowserFinishedTabsClosed, BrowserOpenTabs } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'

import { BrowserTabsApiError } from './browserTabsApi'
import { dashboardMutationJsonHeaders } from './wsTransport'

export const BROWSER_OPEN_TABS_KEY = ['browser', 'open-tabs'] as const
export const BROWSER_OPEN_TABS_REFETCH_MS = 15_000

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { ...init, credentials: 'include' })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new BrowserTabsApiError(response.status, typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {})
  return body as T
}

const listOpenBrowserTabs = () => call<BrowserOpenTabs>('/api/browser/open-tabs')

/** Closes the tabs of finished work among `tabIds`; the server checks each one again. */
export const closeFinishedBrowserTabs = async (tabIds: readonly string[]) =>
  call<BrowserFinishedTabsClosed>('/api/browser/open-tabs/close-finished', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ tabIds }),
  })

export const useBrowserOpenTabs = () =>
  useQuery({ queryKey: BROWSER_OPEN_TABS_KEY, queryFn: listOpenBrowserTabs, refetchInterval: BROWSER_OPEN_TABS_REFETCH_MS })
