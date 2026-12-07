/**
 * Design Mode's routes as the dashboard calls them (PAN-6040, PRD §5.5): notes, pasted note
 * images and host captures for a browser tab. Reads send the session cookie; mutations also send
 * the CSRF header, as every dashboard mutation does. Answers are decoded with the contract
 * schemas, so nothing a page put into a note reaches the UI unchecked. A refused call throws
 * `BrowserNotesApiError` with the route's status and its `error` code (`notes_full`,
 * `selection_gone`, `design_inactive`, …).
 */
import { BrowserNote, BrowserNoteImage, BrowserNotesPrepared, type BrowserNoteCreate, type BrowserNotesPrepareTarget } from '@overdeck/contracts'
import { Schema } from 'effect'

import { dashboardMutationJsonHeaders } from './wsTransport'

export class BrowserNotesApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message)
  }
}

const decodeNotes = Schema.decodeUnknownSync(Schema.Struct({ notes: Schema.Array(BrowserNote) }))
const decodeNote = Schema.decodeUnknownSync(BrowserNote)
const decodeImage = Schema.decodeUnknownSync(BrowserNoteImage)
const decodePrepared = Schema.decodeUnknownSync(BrowserNotesPrepared)

const tabPath = (tabId: string) => `/api/browser/tabs/${encodeURIComponent(tabId)}`

async function refusal(response: Response): Promise<BrowserNotesApiError> {
  const body: unknown = await response.json().catch(() => ({}))
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  return new BrowserNotesApiError(
    response.status,
    typeof record.error === 'string' ? record.error : null,
    typeof record.message === 'string' ? record.message : `The browser request failed (${response.status}).`,
  )
}

/** Mutation headers for a multipart body: the CSRF header, and no JSON content type. */
async function multipartHeaders(): Promise<Record<string, string>> {
  const { 'Content-Type': _json, ...rest } = await dashboardMutationJsonHeaders()
  return rest
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(path, { ...init, credentials: 'include' })
  if (!response.ok) throw await refusal(response)
  return response
}

/** The tab's unsent notes, oldest first. */
export async function listBrowserNotes(tabId: string): Promise<readonly BrowserNote[]> {
  return decodeNotes(await (await request(`${tabPath(tabId)}/notes`)).json()).notes
}

/** Adds a note from the current selection; `markup` is Draw's composed PNG. */
export async function createBrowserNote(tabId: string, note: BrowserNoteCreate, markup?: Blob): Promise<BrowserNote> {
  const form = new FormData()
  form.append('note', JSON.stringify(note))
  if (markup) form.append('markup', markup, 'markup.png')
  const response = await request(`${tabPath(tabId)}/notes`, { method: 'POST', headers: await multipartHeaders(), body: form })
  return decodeNote(await response.json())
}

type NotesChangedListener = (tabId: string) => void
const notesChangedListeners = new Set<NotesChangedListener>()

/**
 * PAN-6041: tells every open Design Mode that a tab's notes changed elsewhere (a send, or a
 * composer message carrying attached notes, removed them), so its tray reloads.
 */
export function onBrowserNotesChanged(listener: NotesChangedListener): () => void {
  notesChangedListeners.add(listener)
  return () => notesChangedListeners.delete(listener)
}

export async function deleteBrowserNote(tabId: string, noteId: string): Promise<void> {
  await request(`${tabPath(tabId)}/notes/${encodeURIComponent(noteId)}`, {
    method: 'DELETE',
    headers: await dashboardMutationJsonHeaders(),
  })
  for (const listener of notesChangedListeners) listener(tabId)
}

/**
 * PAN-6041: copies the notes' screenshots and images to the send target's folder and returns the
 * notes with the copied paths (`POST …/notes/prepare`). Refusals: `notes_gone`, `too_many_files`,
 * `conversation_not_found`, `agent_not_found`, `tab_not_found`.
 */
export async function prepareBrowserNotes(
  tabId: string,
  body: { readonly noteIds: ReadonlyArray<string>; readonly target: BrowserNotesPrepareTarget },
): Promise<BrowserNotesPrepared> {
  const response = await request(`${tabPath(tabId)}/notes/prepare`, {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body),
  })
  return decodePrepared(await response.json())
}

/** Deletes every note of the tab. */
export async function clearBrowserNotes(tabId: string): Promise<void> {
  await request(`${tabPath(tabId)}/notes`, { method: 'DELETE', headers: await dashboardMutationJsonHeaders() })
}

/** Stores a pasted image for a note that is still being written. */
export async function uploadBrowserNoteImage(tabId: string, file: Blob, name: string): Promise<BrowserNoteImage> {
  const form = new FormData()
  form.append('image', file, name)
  const response = await request(`${tabPath(tabId)}/note-images`, { method: 'POST', headers: await multipartHeaders(), body: form })
  return decodeImage(await response.json())
}

/** Where a note's screenshot PNG is served. */
export const browserNoteScreenshotUrl = (tabId: string, noteId: string) =>
  `${tabPath(tabId)}/notes/${encodeURIComponent(noteId)}/screenshot`

/** A host PNG of selected elements (Grab's Screenshot) or of the clean viewport (Draw's frozen frame). */
export async function captureBrowserDesign(
  tabId: string,
  target: { readonly target: 'elements'; readonly ids: ReadonlyArray<string> } | { readonly target: 'viewport' },
): Promise<Blob> {
  const response = await request(`${tabPath(tabId)}/design/capture`, {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(target),
  })
  return response.blob()
}
