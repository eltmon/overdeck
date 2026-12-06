/**
 * Navigation status over the stream (PAN-6039 WI-23, FR-5, ORCA-47): the hovered link's URL in a
 * bubble at the bottom left; a "Still loading…" line with Stop after 30 s of loading; and, for a
 * loopback page that refused the connection (a dev server still starting), a reload every 2 s up
 * to 15 times while the pane is visible, with "Waiting for <host> to start (n/15)" and Stop.
 */
import { useEffect, useState } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserNavStatus.module.css'

export const STALL_MS = 30_000
export const RETRY_MS = 2_000
export const RETRY_ATTEMPTS = 15

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|[^.]+\.localhost)$/i

/** The refused loopback URL to wait for, or null. */
const refusedLoopback = (navStatus: { readonly _tag: string; readonly url?: string; readonly description?: string } | undefined) => {
  if (navStatus?._tag !== 'LoadFailed' || !navStatus.description?.includes('ERR_CONNECTION_REFUSED') || !navStatus.url) return null
  const url = URL.parse(navStatus.url)
  return url && LOOPBACK.test(url.hostname) ? url : null
}

export function BrowserNavStatus() {
  const { snapshot, linkHover, canOperate, actions } = useBrowserChromeContext()
  const status = snapshot?.navStatus
  const loadingUrl = status?._tag === 'Loading' ? status.url : null
  const [stalledUrl, setStalledUrl] = useState<string | null>(null)
  const [wait, setWait] = useState<{ readonly url: string; readonly attempts: number; readonly stopped: boolean } | null>(null)

  // The stall line: 30 s into one load.
  useEffect(() => {
    if (loadingUrl === null) return
    const timer = setTimeout(() => setStalledUrl(loadingUrl), STALL_MS)
    return () => clearTimeout(timer)
  }, [loadingUrl])

  // A refused dev server: reload every 2 s while the pane is visible, up to 15 times.
  const refused = refusedLoopback(status)
  const refusedUrl = refused?.href ?? null
  const attempts = wait?.url === refusedUrl ? wait.attempts : 0
  const stopped = wait?.url === refusedUrl && wait.stopped
  useEffect(() => {
    if (refusedUrl === null || stopped || attempts >= RETRY_ATTEMPTS || !canOperate) return
    const timer = setTimeout(() => {
      if (document.visibilityState === 'hidden') return
      setWait({ url: refusedUrl, attempts: attempts + 1, stopped: false })
      actions.reload()
    }, RETRY_MS)
    return () => clearTimeout(timer)
  }, [refusedUrl, attempts, stopped, canOperate, actions])

  const waitingHost = (() => {
    if (wait === null || wait.stopped || status?._tag === 'Success' || status?._tag === 'Idle') return null
    const current = status && 'url' in status ? status.url : null
    return current === wait.url ? URL.parse(wait.url)?.host ?? null : null
  })()
  const stalled = loadingUrl !== null && stalledUrl === loadingUrl && waitingHost === null

  return (
    <>
      {linkHover ? (
        <div className={styles.bubble} role="status" aria-label="Link address">
          {linkHover}
        </div>
      ) : null}
      {waitingHost ? (
        <div className={styles.line} role="status">
          <span>
            Waiting for {waitingHost} to start ({wait?.attempts}/{RETRY_ATTEMPTS})
          </span>
          <button
            type="button"
            className={styles.action}
            onClick={() => {
              if (wait) setWait({ ...wait, stopped: true })
              actions.stop()
            }}
          >
            Stop
          </button>
        </div>
      ) : stalled ? (
        <div className={styles.line} role="status">
          <span>Still loading…</span>
          <button type="button" className={styles.action} onClick={actions.stop}>
            Stop
          </button>
        </div>
      ) : null}
    </>
  )
}
