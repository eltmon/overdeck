/**
 * The browser capture routes as the dashboard calls them (PAN-6052, browser epic PAN-6035 pillar
 * P16, PRD §6.4): a person's screenshots and recordings of a tab, the captures folder, and Share
 * as artifact. A refused call throws `BrowserTabsApiError` with the route's status and body, whose
 * `message` names the next step.
 */
import type { BrowserCapture, BrowserCaptureList, BrowserRecordingFrameRate } from '@overdeck/contracts'

import { BrowserTabsApiError } from './browserTabsApi'
import { dashboardMutationJsonHeaders } from './wsTransport'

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

const tabPath = (tabId: string, verb: string) => `/api/browser/tabs/${encodeURIComponent(tabId)}/${verb}`

/** The glyph style of key labels in a recording: the viewer's own keyboard. */
export function recordingKeyStyle(): 'mac' | 'pc' {
  const platform = typeof navigator !== 'undefined' ? navigator.platform : ''
  return /mac|iphone|ipad/i.test(platform) ? 'mac' : 'pc'
}

/** Where the dashboard serves a capture file (inline). */
export const captureFileUrl = (name: string) => `/api/browser/captures/${encodeURIComponent(name)}`

export function takeScreenshot(tabId: string): Promise<BrowserCapture> {
  return call<BrowserCapture>(tabPath(tabId, 'screenshot'), { method: 'POST', body: '{}' })
}

export interface RecordingStarted {
  readonly startedAt: string
  readonly endsAt: string
  readonly frameRate: BrowserRecordingFrameRate
  readonly showInput: boolean
}

export function startRecording(tabId: string, keyStyle: 'mac' | 'pc' = recordingKeyStyle()): Promise<RecordingStarted> {
  return call<RecordingStarted>(tabPath(tabId, 'recording'), { method: 'POST', body: JSON.stringify({ action: 'start', keyStyle }) })
}

export function stopRecording(tabId: string): Promise<{ readonly capture: BrowserCapture; readonly truncated: boolean }> {
  return call(tabPath(tabId, 'recording'), { method: 'POST', body: JSON.stringify({ action: 'stop' }) })
}

export function listCaptures(): Promise<BrowserCaptureList> {
  return call<BrowserCaptureList>('/api/browser/captures')
}

export function deleteCapture(name: string): Promise<void> {
  return call<void>(captureFileUrl(name), { method: 'DELETE', body: '{}' })
}

export function revealCapture(name: string): Promise<void> {
  return call<void>(`${captureFileUrl(name)}/reveal`, { method: 'POST', body: '{}' })
}

export function pruneCaptures(): Promise<{ readonly removed: number }> {
  return call('/api/browser/captures/prune', { method: 'POST', body: '{}' })
}

/** The capture as a `File`, for the composer. */
export async function captureFile(capture: Pick<BrowserCapture, 'name' | 'mimeType'>): Promise<File> {
  const response = await fetch(captureFileUrl(capture.name), { credentials: 'include' })
  if (!response.ok) throw new BrowserTabsApiError(response.status, await readBody(response))
  return new File([await response.blob()], capture.name, { type: capture.mimeType })
}

/** PAN-6052 (D-14): the share-artifact answer; `created` is false when the artifact was published again. */
export interface SharedDocumentArtifact {
  readonly slug: string
  readonly url: string
  readonly created: boolean
}

/** Shares the tab's local HTML document as an artifact. A 422 error body carries `findings`. */
export function shareDocumentArtifact(tabId: string): Promise<SharedDocumentArtifact> {
  return call<SharedDocumentArtifact>(tabPath(tabId, 'share-artifact'), { method: 'POST', body: '{}' })
}
