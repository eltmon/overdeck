// The permission to open a file outside of the home folder and the projects (PAN-7858).
//
// The server decides and keeps it. These calls ask for the state of a file and
// send a person's click back with what the page showed; a 409 means that this is
// no longer true and carries the new state.
import type { OutsideFileState, OutsideFolders } from '@overdeck/contracts'
import { fetchWithTimeout } from '../../../lib/apiFetch'
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport'

const BASE = '/api/explorer/outside'

export interface AllowAnswer {
  /** The file is not what the page showed; nothing was allowed. */
  changed: boolean
  state: OutsideFileState
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json().catch(() => ({}))) as Record<string, unknown>
}

function failure(body: Record<string, unknown>, status: number): Error {
  const text = body['message'] ?? body['error']
  return new Error(typeof text === 'string' ? text : `The server answered ${status}`)
}

/** The state of an absolute path, or of a link target `path` in the explorer root `rootId`. */
export async function fetchOutsideFile(path: string, rootId?: string): Promise<OutsideFileState> {
  const query = new URLSearchParams(rootId === undefined ? { path } : { root: rootId, path })
  const response = await fetchWithTimeout(`${BASE}?${query}`, { credentials: 'include' })
  const body = await bodyOf(response)
  if (!response.ok) throw failure(body, response.status)
  return body as unknown as OutsideFileState
}

async function allow(url: string, sent: Record<string, unknown>): Promise<AllowAnswer> {
  const response = await fetchWithTimeout(url, {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(sent),
  })
  const body = await bodyOf(response)
  if (response.ok) return { changed: false, state: body as unknown as OutsideFileState }
  if (response.status === 409 && body['error'] === 'changed') return { changed: true, state: body['state'] as OutsideFileState }
  throw failure(body, response.status)
}

/** The click on Open anyway. */
export function allowFileOnce(shown: OutsideFileState): Promise<AllowAnswer> {
  return allow(`${BASE}/open`, { path: shown.path, identity: shown.identity })
}

/** The click on Always allow the folder. */
export function allowFolder(shown: OutsideFileState): Promise<AllowAnswer> {
  return allow(`${BASE}/folders`, { path: shown.path, folder: shown.folder?.path })
}

export async function fetchOutsideFolders(): Promise<OutsideFolders['folders']> {
  const response = await fetchWithTimeout(`${BASE}/folders`, { credentials: 'include' })
  const body = await bodyOf(response)
  if (!response.ok) throw failure(body, response.status)
  return (body as unknown as OutsideFolders).folders
}

/** Removes one allowed folder; answers the folders that are left. */
export async function removeOutsideFolder(path: string): Promise<OutsideFolders['folders']> {
  const response = await fetchWithTimeout(`${BASE}/folders?${new URLSearchParams({ path })}`, {
    method: 'DELETE',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
  })
  const body = await bodyOf(response)
  if (!response.ok) throw failure(body, response.status)
  return (body as unknown as OutsideFolders).folders
}
