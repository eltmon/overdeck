/**
 * The toast a saved capture shows (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-10, D-15):
 * "Screenshot saved" or "Recording saved", with Attach to chat (a screenshot of a
 * conversation-owned tab, at most 5 MiB), Copy path, Show in folder and Open. It renders through
 * `toast.custom`, outside the pane's chrome context, so it takes its owner and deck as props.
 * `captureScreenshot`, `startTabRecording` and `stopTabRecording` are the pane's capture actions.
 */
import type { BrowserCapture, BrowserTabOwner } from '@overdeck/contracts'
import { toast } from 'sonner'

import { captureFile, captureFileUrl, revealCapture, startRecording, stopRecording, takeScreenshot } from '../../../../lib/browserCapturesApi'
import { useComposerStore } from '../../../../lib/composerStore'
import { openConversationBeside } from '../../openConversationInDeck'
import styles from './BrowserCaptureToast.module.css'
import { isNativeUnsupportedMessage, useNativeNoticeStore } from './NativeUnsupportedNotice'

/** The composer's attachment limit (`MAX_UPLOAD_BYTES`, src/lib/overdeck/conversation-message.ts). */
export const CAPTURE_ATTACH_MAX_BYTES = 5 * 1024 * 1024
export const CAPTURE_TOO_LARGE_TO_ATTACH = "Screenshots over 5 MiB can't be attached. Copy the path instead."

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export interface BrowserCaptureToastProps {
  readonly capture: BrowserCapture
  readonly truncated?: boolean
  /** Why the recording ended, when something other than Stop ended it. */
  readonly note?: string
  readonly owner: BrowserTabOwner
  readonly deckKey: string
  readonly onDismiss: () => void
}

export function captureToastTitle(capture: BrowserCapture, truncated: boolean): string {
  if (capture.kind === 'screenshot') return 'Screenshot saved'
  return truncated ? 'Recording saved (stopped at the 500 MiB limit)' : 'Recording saved'
}

export function BrowserCaptureToast({ capture, truncated = false, note, owner, deckKey, onDismiss }: BrowserCaptureToastProps) {
  const attachable = capture.kind === 'screenshot' && owner.kind === 'conversation'
  const tooLarge = capture.sizeBytes > CAPTURE_ATTACH_MAX_BYTES
  const attach = () => {
    if (owner.kind !== 'conversation') return
    captureFile(capture).then(
      (file) => {
        useComposerStore.getState().enqueueAttachments(owner.name, [file])
        openConversationBeside(deckKey, owner.name, owner.name)
        onDismiss()
      },
      (error: unknown) => toast(`Couldn't attach the screenshot: ${messageOf(error)}`),
    )
  }
  const copyPath = () => {
    navigator.clipboard.writeText(capture.path).then(
      () => toast('Path copied'),
      (error: unknown) => toast(`Couldn't copy the path: ${messageOf(error)}`),
    )
  }
  const reveal = () => {
    revealCapture(capture.name).catch((error: unknown) => toast(`Couldn't show the file: ${messageOf(error)}`))
  }
  return (
    <div className={styles.toast} role="status" aria-label={captureToastTitle(capture, truncated)}>
      <div className={styles.title}>{captureToastTitle(capture, truncated)}</div>
      {note ? <div className={styles.note}>{note}</div> : null}
      <div className={styles.name}>{capture.name}</div>
      <div className={styles.actions}>
        {attachable ? (
          <button type="button" className={styles.action} disabled={tooLarge} title={tooLarge ? CAPTURE_TOO_LARGE_TO_ATTACH : undefined} onClick={attach}>
            Attach to chat
          </button>
        ) : null}
        <button type="button" className={styles.action} onClick={copyPath}>
          Copy path
        </button>
        <button type="button" className={styles.action} onClick={reveal}>
          Show in folder
        </button>
        <button type="button" className={styles.action} onClick={() => window.open(captureFileUrl(capture.name), '_blank', 'noopener,noreferrer')}>
          Open
        </button>
      </div>
      {attachable && tooLarge ? <div className={styles.note}>{CAPTURE_TOO_LARGE_TO_ATTACH}</div> : null}
    </div>
  )
}

/** Shows the toast of a saved capture. */
export function showCaptureToast(props: Omit<BrowserCaptureToastProps, 'onDismiss'>): void {
  toast.custom((id) => <BrowserCaptureToast {...props} onDismiss={() => toast.dismiss(id)} />, { duration: 10_000 })
}

/** Where a pane's capture actions run: its shown tab, owner and deck. */
export interface CaptureTarget {
  readonly tabId: string | null
  readonly owner: BrowserTabOwner
  readonly deckKey: string
}

/** Takes a screenshot of the shown tab and shows its toast; a refusal toasts the route's message. */
export function captureScreenshot(target: CaptureTarget): void {
  if (!target.tabId) return
  takeScreenshot(target.tabId).then(
    (capture) => showCaptureToast({ capture, owner: target.owner, deckKey: target.deckKey }),
    (error: unknown) => toast(messageOf(error)),
  )
}

/** Starts recording the shown tab; the stream's `recordingState` shows it. */
export function startTabRecording(target: CaptureTarget): void {
  if (!target.tabId) return
  const tabId = target.tabId
  startRecording(tabId).catch((error: unknown) => {
    // PAN-6050 D-8: a native tab without the engine offers Stream this tab instead of a toast.
    if (isNativeUnsupportedMessage(messageOf(error))) useNativeNoticeStore.getState().show(tabId, messageOf(error))
    else toast(messageOf(error))
  })
}

/** Stops the shown tab's recording and shows its toast. */
export function stopTabRecording(target: CaptureTarget): void {
  if (!target.tabId) return
  stopRecording(target.tabId).then(
    ({ capture, truncated }) => showCaptureToast({ capture, truncated, owner: target.owner, deckKey: target.deckKey }),
    (error: unknown) => toast(messageOf(error)),
  )
}
