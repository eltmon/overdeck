/**
 * Files dropped on the stream (PAN-6039, D-19). Stub of the chrome shell (§6.6): the `drop-ui`
 * item fills it.
 */
import type { BrowserViewerOutput } from '@overdeck/contracts'

import type { BrowserChromeContextValue } from './browserChromeContext'

export type BrowserDropTicketOutput = Extract<BrowserViewerOutput, { readonly type: 'dropTicket' }>

export interface BrowserDrop {
  /** Files dropped at a page point (page CSS px). */
  readonly onDropFiles: (files: File[], point: { readonly x: number; readonly y: number }) => void
  /** Files are dragged over the stream, or left it. */
  readonly onDragState: (over: boolean) => void
  /** The host's answer to `dropStart`. */
  readonly onDropTicket: (output: BrowserDropTicketOutput) => void
  /** True while files are dragged over the stream. */
  readonly dragging: boolean
}

export function useBrowserDrop(_ctx: BrowserChromeContextValue): BrowserDrop {
  // overdeck:p3-stub
  return { onDropFiles: () => undefined, onDragState: () => undefined, onDropTicket: () => undefined, dragging: false }
}
