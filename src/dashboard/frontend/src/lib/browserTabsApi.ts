/**
 * The browser host's tab routes as the dashboard calls them (PAN-6038, PRD D-11, D-12). Reads
 * send the session cookie; mutations also send the CSRF header, as every dashboard mutation does.
 * A refused call throws `BrowserTabsApiError` with the route's status and JSON body, so callers
 * can tell a tab limit (409 `tab_limit_reached`) or an engine that cannot run (503
 * `browser_unavailable`) from other failures.
 */
import type { BrowserDocumentRef, BrowserEngineInstall, BrowserExecutionHost, BrowserHostStatus, BrowserTabListResult, BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts'

import { dashboardMutationJsonHeaders } from './wsTransport'

export class BrowserTabsApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: Readonly<Record<string, unknown>>,
  ) {
    super(typeof body.message === 'string' ? body.message : `The browser request failed (${status}).`)
  }
}

const readBody = async (response: Response): Promise<Record<string, unknown>> => {
  const parsed: unknown = await response.json().catch(() => ({}))
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const mutation = init.method !== undefined && init.method !== 'GET'
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    ...(mutation ? { headers: { ...(await dashboardMutationJsonHeaders()), ...init.headers } } : {}),
  })
  if (!response.ok) throw new BrowserTabsApiError(response.status, await readBody(response))
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

const tabPath = (tabId: string) => `/api/browser/tabs/${encodeURIComponent(tabId)}`

/** The tab, or null when it no longer exists. */
export async function getBrowserTab(tabId: string): Promise<BrowserTabSnapshot | null> {
  try {
    return await call<BrowserTabSnapshot>(tabPath(tabId))
  } catch (error) {
    if (error instanceof BrowserTabsApiError && error.status === 404) return null
    throw error
  }
}

/**
 * The owner's tabs, hidden ones excluded. A floating owner lists its group's tabs (PAN-6039
 * D-18); one without a group (a pane from before P3) has no listing.
 */
export async function listOwnerTabs(owner: BrowserTabOwner): Promise<readonly BrowserTabSnapshot[]> {
  if (owner.kind === 'floating' && owner.group === undefined) return []
  const query =
    owner.kind === 'conversation'
      ? `conversation=${encodeURIComponent(owner.name)}`
      : owner.kind === 'issue'
        ? `issue=${encodeURIComponent(owner.issueId)}`
        : `floatingGroup=${encodeURIComponent(owner.group ?? '')}`
  return (await call<BrowserTabListResult>(`/api/browser/tabs?${query}`)).tabs
}

/**
 * PAN-6045: `profileId` opens the tab in that profile (the cookie-import wizard's "Open a tab with this profile").
 * PAN-6047: `executionHost` opens it on that machine (D-12, operator only).
 * PAN-6052: `document` opens a local file named by an explorer root and a path in it.
 */
export function openBrowserTab(input: {
  readonly owner: BrowserTabOwner
  readonly url?: string
  readonly profileId?: string
  readonly executionHost?: BrowserExecutionHost
  readonly document?: BrowserDocumentRef
}): Promise<BrowserTabSnapshot> {
  return call<BrowserTabSnapshot>('/api/browser/tabs', {
    method: 'POST',
    body: JSON.stringify({
      owner: input.owner,
      ...(input.url ? { url: input.url } : {}),
      ...(input.profileId ? { profileId: input.profileId } : {}),
      ...(input.executionHost ? { executionHost: input.executionHost } : {}),
      ...(input.document ? { document: input.document } : {}),
    }),
  })
}

/** PAN-6047: where an issue's or conversation's new tabs browse from by default. */
export async function getOwnerDefaultExecutionHost(owner: BrowserTabOwner): Promise<BrowserExecutionHost> {
  if (owner.kind === 'floating') return { kind: 'local' }
  const query = owner.kind === 'conversation' ? `conversation=${encodeURIComponent(owner.name)}` : `issue=${encodeURIComponent(owner.issueId)}`
  return (await call<BrowserTabListResult>(`/api/browser/tabs?${query}`)).defaultExecutionHost ?? { kind: 'local' }
}

/** PAN-6047: opens the tab again on another machine (`POST /api/browser/tabs/:tabId/reopen`), closing the old one. */
export function reopenBrowserTabOn(tabId: string, executionHost: BrowserExecutionHost): Promise<BrowserTabSnapshot> {
  return call<BrowserTabSnapshot>(`${tabPath(tabId)}/reopen`, { method: 'POST', body: JSON.stringify({ executionHost }) })
}

/**
 * PAN-6052 (D-16a): navigates a tab through the route, which opens a `file:///` address as a local
 * document (the stream never carries one).
 */
export function navigateBrowserTab(tabId: string, url: string): Promise<BrowserTabSnapshot> {
  return call<BrowserTabSnapshot>(`${tabPath(tabId)}/navigate`, { method: 'POST', body: JSON.stringify({ url }) })
}

export function closeBrowserTab(tabId: string): Promise<void> {
  return call<void>(tabPath(tabId), { method: 'DELETE' })
}

/** Gives an Unloaded, Crashed or Unavailable tab a live page again. */
export function loadBrowserTab(tabId: string): Promise<BrowserTabSnapshot> {
  return call<BrowserTabSnapshot>(`${tabPath(tabId)}/load`, { method: 'POST', body: '{}' })
}

/** PAN-6050 FR-6: reopens the tab streamed (`server`) or in the desktop app (`desktop`) at its URL. */
export function renderBrowserTab(tabId: string, render: 'server' | 'desktop'): Promise<BrowserTabSnapshot> {
  return call<BrowserTabSnapshot>(`${tabPath(tabId)}/render`, { method: 'POST', body: JSON.stringify({ render }) })
}

/** PAN-6039: where a finished download is fetched (Save to this device). */
export const browserDownloadPath = (tabId: string, downloadId: string) => `${tabPath(tabId)}/downloads/${encodeURIComponent(downloadId)}`

/** Cancels a download in progress. */
export function cancelBrowserDownload(tabId: string, downloadId: string): Promise<void> {
  return call<void>(`${browserDownloadPath(tabId, downloadId)}/cancel`, { method: 'POST', body: '{}' })
}

/** Shows a finished download in its folder on the server's machine. */
export function revealBrowserDownload(tabId: string, downloadId: string): Promise<void> {
  return call<void>(`${browserDownloadPath(tabId, downloadId)}/reveal`, { method: 'POST', body: '{}' })
}

export function getBrowserHostStatus(): Promise<BrowserHostStatus> {
  return call<BrowserHostStatus>('/api/browser/status')
}

/** PAN-6336 FR-5: starts the browser engine install (the Install browser engine button). A 409 rejects. */
export function startBrowserEngineInstall(): Promise<{ engineReady: boolean; install?: BrowserEngineInstall }> {
  return call<{ engineReady: boolean; install?: BrowserEngineInstall }>('/api/browser/engine/install', { method: 'POST', body: '{}' })
}
