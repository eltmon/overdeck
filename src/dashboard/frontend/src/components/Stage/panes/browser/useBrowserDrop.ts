/**
 * Files dropped on the stream (PAN-6039 WI-31, D-19, FR-17). While files are dragged over the
 * stream the overlay says what a drop does. A drop sends `dropStart` with the page point and the
 * file count, waits up to 5 s for the host's `dropTicket`, then posts the files to
 * `/api/browser/tabs/<tab>/drop/<id>`. A viewer that does not control the tab is told to take
 * control. The hook (called by BrowserPane) and BrowserDropOverlay share the pane's drag state.
 * PAN-6052 (ORCA-54, D-16): files dragged from the explorer are fetched from
 * `/api/explorer/download` and dropped the same way; folders are skipped.
 */
import { BROWSER_DROP_MAX_FILES, type BrowserViewerOutput } from '@overdeck/contracts'
import { create } from 'zustand'

import { useExplorerStore } from '../../../explorer/explorerStore'
import { dashboardMutationJsonHeaders } from '../../../../lib/wsTransport'
import type { BrowserChromeContextValue } from './browserChromeContext'

export type BrowserDropTicketOutput = Extract<BrowserViewerOutput, { readonly type: 'dropTicket' }>

export const DROP_TICKET_WAIT_MS = 5_000
const NOTICE_MS = 4_000
export const TAKE_CONTROL_TO_DROP = 'Take control to drop files'
export const FOLDERS_NOT_DROPPED = "Folders can't be dropped on a page."

interface PaneDropState {
  readonly over: boolean
  readonly notice: string | null
}

interface DropStore {
  readonly byPane: Readonly<Record<string, PaneDropState | undefined>>
  set(paneId: string, patch: Partial<PaneDropState>): void
}

export const useBrowserDropStore = create<DropStore>((set) => ({
  byPane: {},
  set: (paneId, patch) =>
    set((state) => ({ byPane: { ...state.byPane, [paneId]: { over: false, notice: null, ...state.byPane[paneId], ...patch } } })),
}))

/** The pane's pending drop, waiting for its ticket. */
const waiting = new Map<string, (ticket: BrowserDropTicketOutput) => void>()

export interface BrowserDrop {
  /** Files dropped at a page point (page CSS px). */
  readonly onDropFiles: (files: File[], point: { readonly x: number; readonly y: number }) => void
  /** PAN-6052: explorer files (`readExplorerMove`'s payload) dropped at a page point. */
  readonly onDropExplorer: (payload: { readonly rootId: string; readonly paths: readonly string[] }, point: { readonly x: number; readonly y: number }) => void
  /** Files are dragged over the stream, or left it. */
  readonly onDragState: (over: boolean) => void
  /** The host's answer to `dropStart`. */
  readonly onDropTicket: (output: BrowserDropTicketOutput) => void
  /** True while files are dragged over the stream. */
  readonly dragging: boolean
}

async function postDrop(tabId: string, ticketId: string, files: readonly File[]): Promise<void> {
  const form = new FormData()
  for (const file of files) form.append('file', file, file.name)
  // The browser sets the multipart boundary; keep only the CSRF header.
  const { 'Content-Type': _json, ...headers } = (await dashboardMutationJsonHeaders()) as Record<string, string>
  const response = await fetch(`/api/browser/tabs/${encodeURIComponent(tabId)}/drop/${encodeURIComponent(ticketId)}`, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: form,
  })
  if (response.ok) return
  const body = (await response.json().catch(() => ({}))) as { error?: string; message?: string }
  throw new Error(
    body.error === 'drop_too_large'
      ? `At most ${BROWSER_DROP_MAX_FILES} files and 100 MB can be dropped at once.`
      : (body.message ?? `The drop failed (${response.status}).`),
  )
}

/** Whether the explorer tree lists `path` of `rootId` as a folder (the dragged rows were shown, so their listing is loaded). */
function isExplorerFolder(rootId: string, path: string): boolean {
  const root = useExplorerStore.getState().roots[rootId]
  if (!root) return false
  if (root.dirs[path]) return true
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  return root.dirs[parent]?.entries.some((entry) => entry.path === path && entry.kind === 'dir') ?? false
}

/** An explorer file as a `File`, downloaded from the explorer route. */
async function explorerFile(rootId: string, path: string): Promise<File> {
  const query = new URLSearchParams({ root: rootId, path })
  const response = await fetch(`/api/explorer/download?${query.toString()}`, { credentials: 'include' })
  if (!response.ok) throw new Error(`Couldn't read ${path} (${response.status}).`)
  const blob = await response.blob()
  return new File([blob], path.slice(path.lastIndexOf('/') + 1), { type: blob.type })
}

export function useBrowserDrop(ctx: BrowserChromeContextValue): BrowserDrop {
  const paneId = ctx.paneId
  const state = useBrowserDropStore((store) => store.byPane[paneId])
  const setState = useBrowserDropStore((store) => store.set)
  const notify = (notice: string) => {
    setState(paneId, { notice })
    setTimeout(() => {
      if (useBrowserDropStore.getState().byPane[paneId]?.notice === notice) setState(paneId, { notice: null })
    }, NOTICE_MS)
  }
  const dropFiles: BrowserDrop['onDropFiles'] = (files, point) => {
    const tabId = ctx.tabId
    if (!ctx.canOperate || tabId === null) return notify(TAKE_CONTROL_TO_DROP)
    const chosen = files.slice(0, BROWSER_DROP_MAX_FILES)
    const ticket = new Promise<BrowserDropTicketOutput>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(paneId)
        reject(new Error('The page did not answer the drop.'))
      }, DROP_TICKET_WAIT_MS)
      waiting.set(paneId, (output) => {
        clearTimeout(timer)
        resolve(output)
      })
    })
    if (!ctx.send({ type: 'dropStart', x: point.x, y: point.y, count: chosen.length })) {
      waiting.delete(paneId)
      return notify(TAKE_CONTROL_TO_DROP)
    }
    void ticket
      .then((output) => postDrop(tabId, output.id, chosen))
      .catch((error: unknown) => notify(error instanceof Error ? error.message : String(error)))
  }
  return {
    dragging: state?.over === true,
    onDragState: (over) => setState(paneId, { over }),
    onDropTicket: (output) => {
      const resolve = waiting.get(paneId)
      waiting.delete(paneId)
      resolve?.(output)
    },
    onDropFiles: dropFiles,
    onDropExplorer: (payload, point) => {
      if (!ctx.canOperate || ctx.tabId === null) return notify(TAKE_CONTROL_TO_DROP)
      const paths = payload.paths.filter((path) => !isExplorerFolder(payload.rootId, path))
      if (paths.length < payload.paths.length) notify(FOLDERS_NOT_DROPPED)
      if (paths.length === 0) return
      Promise.all(paths.slice(0, BROWSER_DROP_MAX_FILES).map((path) => explorerFile(payload.rootId, path))).then(
        (files) => dropFiles(files, point),
        (error: unknown) => notify(error instanceof Error ? error.message : String(error)),
      )
    },
  }
}
