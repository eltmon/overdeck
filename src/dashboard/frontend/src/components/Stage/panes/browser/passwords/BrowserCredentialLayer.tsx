/**
 * The credential layer over the stream (PAN-6046 PRD §5.10, D-16): the save-password card, the
 * fill dropdown with its one-line failure, and the system-password dialog a fill may need, for the
 * controlling viewer. Mounted in the stream overlay with one line of `BrowserPane`.
 */
import type { StreamBox } from '../BrowserStreamView'
import { BrowserPasswordFillDropdown, BrowserPasswordFillError } from './BrowserPasswordFillDropdown'
import { BrowserPasswordSavePrompt } from './BrowserPasswordSavePrompt'
import { SystemPasswordDialog } from './SystemPasswordDialog'
import { fillFailureMessage, type BrowserCredentials } from './useBrowserCredentials'

export interface BrowserCredentialLayerProps {
  readonly credentials: BrowserCredentials
  /** Maps a page box (CSS px, viewport-relative) to the overlay; null when the stream has no frame. */
  readonly toLocal?: (box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }) => StreamBox | null
}

export function BrowserCredentialLayer({ credentials, toLocal }: BrowserCredentialLayerProps) {
  const prompt = credentials.savePrompt
  const field = credentials.isController ? credentials.field : null
  const anchor = field ? (toLocal?.(field.rect) ?? null) : null
  const error = credentials.isController ? credentials.fillError : null
  return (
    <>
      {prompt && credentials.isController && credentials.promptOpen ? (
        <BrowserPasswordSavePrompt key={prompt.promptId} credentials={credentials} />
      ) : null}
      {field && !credentials.reauthFill ? <BrowserPasswordFillDropdown key={field.fieldToken} credentials={credentials} anchor={anchor} /> : null}
      {error ? (
        <BrowserPasswordFillError
          key={error.requestId}
          message={fillFailureMessage(error.reason)}
          anchor={toLocal?.(error.rect) ?? null}
        />
      ) : null}
      {credentials.reauthFill && credentials.tabId ? (
        <SystemPasswordDialog
          purpose="fill"
          tabId={credentials.tabId}
          onVerified={(ticket) => credentials.finishReauth(ticket)}
          onCancel={() => credentials.finishReauth(null)}
        />
      ) : null}
    </>
  )
}
