/**
 * Clipboard copy-out and rich paste for the stream (PAN-6039 WI-30, D-10, FR-17). Ctrl/⌘+C and X
 * while controlling go to the page as edit commands, so the page's own copy runs; what it copies
 * comes back as a `clipboard` output and is written to this viewer's clipboard (text, or an image
 * as PNG). A paste carrying HTML goes to the page as a rich `paste`; a plain one is left to the
 * stream's `text` input. A clipboard the browser refuses is reported (NFR-3).
 */
import type { BrowserViewerOutput } from '@overdeck/contracts'
import { toast } from 'sonner'

import type { BrowserChromeContextValue } from './browserChromeContext'
import { CLIPBOARD_BLOCKED } from './BrowserContextMenu'

export type BrowserClipboardOutput = Extract<BrowserViewerOutput, { readonly type: 'clipboard' }>

export interface BrowserClipboard {
  /** Ctrl/⌘+C or X while controlling; true when sent as an edit command instead of a key. */
  readonly onEditShortcut: (command: 'copy' | 'cut') => boolean
  /** A paste with more than plain text; true when sent as a rich paste. */
  readonly onRichPaste: (data: DataTransfer) => boolean
  /** What the page copied, for this viewer's clipboard. */
  readonly onClipboard: (output: BrowserClipboardOutput) => void
}

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))

/** An image as a PNG blob: as it is, or redrawn through a canvas. */
async function pngOf(image: { readonly mime: string; readonly base64: string }): Promise<Blob> {
  const blob = new Blob([bytesOf(image.base64)], { type: image.mime })
  if (image.mime === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
  return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('The image could not be converted.'))), 'image/png'))
}

export async function writeClipboardOutput(output: BrowserClipboardOutput): Promise<void> {
  if (output.text !== undefined) return navigator.clipboard.writeText(output.text)
  if (output.image) {
    const png = await pngOf(output.image)
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
  }
}

export function useBrowserClipboard(ctx: BrowserChromeContextValue): BrowserClipboard {
  return {
    onEditShortcut: (command) => ctx.canOperate && ctx.send({ type: 'editCommand', command }),
    onRichPaste: (data) => {
      const html = data.getData('text/html')
      if (!ctx.canOperate || html === '') return false
      return ctx.send({ type: 'paste', text: data.getData('text/plain'), html })
    },
    onClipboard: (output) => void writeClipboardOutput(output).catch(() => toast.error(CLIPBOARD_BLOCKED)),
  }
}
