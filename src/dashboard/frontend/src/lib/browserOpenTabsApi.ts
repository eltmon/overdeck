/**
 * PAN-7711: every open browser tab of every conversation and issue (`GET /api/browser/open-tabs`).
 * The list is read again every 15 s while it is on the screen; reading it is not a view of a tab.
 */
import type { BrowserOpenTabs } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'

import { BrowserTabsApiError } from './browserTabsApi'

export const BROWSER_OPEN_TABS_KEY = ['browser', 'open-tabs'] as const
export const BROWSER_OPEN_TABS_REFETCH_MS = 15_000

async function listOpenBrowserTabs(): Promise<BrowserOpenTabs> {
  const response = await fetch('/api/browser/open-tabs', { credentials: 'include' })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new BrowserTabsApiError(response.status, typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {})
  return body as BrowserOpenTabs
}

export const useBrowserOpenTabs = () =>
  useQuery({ queryKey: BROWSER_OPEN_TABS_KEY, queryFn: listOpenBrowserTabs, refetchInterval: BROWSER_OPEN_TABS_REFETCH_MS })
