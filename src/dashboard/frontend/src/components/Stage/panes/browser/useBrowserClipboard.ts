/**
 * Clipboard copy-out and rich paste (PAN-6039, D-10). Stub of the chrome shell (§6.6): the
 * `clipboard-ui` item fills it.
 */
import type { BrowserViewerOutput } from '@overdeck/contracts'

import type { BrowserChromeContextValue } from './browserChromeContext'

export type BrowserClipboardOutput = Extract<BrowserViewerOutput, { readonly type: 'clipboard' }>

export interface BrowserClipboard {
  /** Ctrl/⌘+C or X while controlling; true when sent as an edit command instead of a key. */
  readonly onEditShortcut: (command: 'copy' | 'cut') => boolean
  /** A paste with more than plain text; true when sent as a rich paste. */
  readonly onRichPaste: (data: DataTransfer) => boolean
  /** What the page copied, for this viewer's clipboard. */
  readonly onClipboard: (output: BrowserClipboardOutput) => void
}

export function useBrowserClipboard(_ctx: BrowserChromeContextValue): BrowserClipboard {
  // overdeck:p3-stub
  return { onEditShortcut: () => false, onRichPaste: () => false, onClipboard: () => undefined }
}
