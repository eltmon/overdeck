/**
 * The toolbar's capture button (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-15, T3-25):
 * click takes a screenshot of the shown tab, Shift-click starts recording it (t3code's copy:
 * "Screenshot · Shift-click to record"). While the tab records, the button becomes "Stop
 * recording" with the elapsed time and a red dot. Any viewer may capture; it needs no control.
 */
import { Camera, Square } from 'lucide-react'
import { useEffect, useState } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserCaptureButton.module.css'
import { captureScreenshot, startTabRecording, stopTabRecording } from './BrowserCaptureToast'
import paneStyles from './BrowserPane.module.css'

/** `m:ss` of the time since `startedAt`. */
export function recordingElapsed(startedAt: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** The current time, once a second while `active`. */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

export function BrowserCaptureButton() {
  const { tabId, owner, deckKey, recording } = useBrowserChromeContext()
  const now = useClock(recording !== null)
  const target = { tabId, owner, deckKey }
  // An agent's recording is stopped by the agent (browser_record stop), not from the pane.
  if (recording?.by === 'agent') {
    return (
      <span className={styles.recording} role="status" aria-label="An agent is recording this tab" title="An agent is recording this tab">
        <span className={styles.dot} aria-hidden="true" />
        <span className={styles.elapsed}>{recordingElapsed(recording.startedAt, now)}</span>
      </span>
    )
  }
  if (recording) {
    return (
      <button type="button" className={styles.recording} aria-label="Stop recording" title="Stop recording" onClick={() => stopTabRecording(target)}>
        <span className={styles.dot} aria-hidden="true" />
        <Square size={11} aria-hidden="true" />
        <span className={styles.elapsed}>{recordingElapsed(recording.startedAt, now)}</span>
      </button>
    )
  }
  return (
    <button
      type="button"
      className={paneStyles.iconButton}
      aria-label="Capture screenshot"
      title="Screenshot · Shift-click to record"
      disabled={tabId === null}
      onClick={(event) => (event.shiftKey ? startTabRecording(target) : captureScreenshot(target))}
    >
      <Camera size={15} aria-hidden="true" />
    </button>
  )
}
