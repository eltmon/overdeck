/**
 * Browser history as the dashboard reads and edits it (PAN-6039 WI-12, FR-3): the server keeps
 * it per project and profile. Reads send the session cookie; mutations also send the CSRF
 * header. A refused call throws `BrowserTabsApiError` with the route's status and body.
 */
import type { BrowserClosedTab, BrowserHistoryEntry, BrowserHistoryPage, BrowserTabOwner } from '@overdeck/contracts'

import { BrowserTabsApiError } from './browserTabsApi'
import { dashboardMutationJsonHeaders } from './wsTransport'

export interface BrowserHistoryQuery {
  /** Absent: every project. */
  readonly project?: string
  /** Matches the URL or the title. */
  readonly q?: string
  readonly order?: 'recent' | 'frequent'
  readonly limit?: number
  readonly cursor?: string
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const mutation = init.method !== undefined && init.method !== 'GET'
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    ...(mutation ? { headers: await dashboardMutationJsonHeaders() } : {}),
  })
  if (!response.ok) {
    const parsed: unknown = await response.json().catch(() => ({}))
    throw new BrowserTabsApiError(response.status, typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {})
  }
  return (await response.json()) as T
}

const searchOf = (query: BrowserHistoryQuery) => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
  return params.size > 0 ? `?${params.toString()}` : ''
}

export function listBrowserHistory(query: BrowserHistoryQuery = {}): Promise<BrowserHistoryPage> {
  return call<BrowserHistoryPage>(`/api/browser/history${searchOf(query)}`)
}

/** Deletes one entry; the answer is the entry, for Undo. */
export async function removeBrowserHistoryEntry(entryId: string): Promise<BrowserHistoryEntry> {
  return (await call<{ entry: BrowserHistoryEntry }>(`/api/browser/history/${encodeURIComponent(entryId)}`, { method: 'DELETE' })).entry
}

/** Puts back an entry `removeBrowserHistoryEntry` returned. */
export async function restoreBrowserHistoryEntry(entry: BrowserHistoryEntry): Promise<BrowserHistoryEntry> {
  return (await call<{ entry: BrowserHistoryEntry }>('/api/browser/history', { method: 'POST', body: JSON.stringify(entry) })).entry
}

/** Clears a project's history, or all history; returns how many entries went. */
export async function clearBrowserHistory(project?: string): Promise<number> {
  return (await call<{ removed: number }>(`/api/browser/history${searchOf({ ...(project ? { project } : {}) })}`, { method: 'DELETE' })).removed
}

/** PAN-7711: the owner's tabs that Overdeck closed, newest first. A floating pane has none. */
export async function listClosedBrowserTabs(owner: BrowserTabOwner): Promise<readonly BrowserClosedTab[]> {
  if (owner.kind === 'floating') return []
  const query = owner.kind === 'conversation' ? `conversation=${encodeURIComponent(owner.name)}` : `issue=${encodeURIComponent(owner.issueId)}`
  return (await call<{ tabs: readonly BrowserClosedTab[] }>(`/api/browser/closed-tabs?${query}`)).tabs
}

/** PAN-7711: takes a closed tab off the list. */
export async function removeClosedBrowserTab(closedTabId: string): Promise<boolean> {
  return (await call<{ removed: boolean }>(`/api/browser/closed-tabs/${encodeURIComponent(closedTabId)}`, { method: 'DELETE' })).removed
}
