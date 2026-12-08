/**
 * PAN-6336 (FR-4, FR-5): the browser engine install view, shared by the browser pane and
 * Settings → Browser. Overdeck installs its own Chromium, so this never shows a command to copy.
 *
 * - Installing (`engine_installing`, or an install job `Running`): "Installing the browser
 *   engine…" with the download percentage. It polls `GET /api/browser/status` every 2 s, only
 *   while the install runs.
 * - Not installed (`engine_not_installed`, no job running, for example after a failed job): the
 *   failed job's message and an **Install browser engine** button that posts
 *   `/api/browser/engine/install` and switches to the installing view.
 * - Settled (the engine is ready, or now fails for a reason no install fixes): calls `onReady`
 *   once, so the pane retries the tab and shows whatever the engine says next.
 */
import type { BrowserHostStatus } from '@overdeck/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'

import { getBrowserHostStatus, startBrowserEngineInstall } from '../../../../lib/browserTabsApi'
import styles from './BrowserPane.module.css'

export type BrowserEngineInstallReason = 'engine_not_installed' | 'engine_installing'

const POLL_MS = 2_000

type Shown = { readonly kind: 'installing'; readonly progress: number | null } | { readonly kind: 'not-installed' } | { readonly kind: 'settled' }

const installRunning = (status: BrowserHostStatus | undefined) =>
  status !== undefined &&
  (status.install?._tag === 'Running' || (status.engine.ok === false && status.engine.reason === 'engine_installing'))

function shownFrom(status: BrowserHostStatus): Shown {
  if (installRunning(status)) {
    return { kind: 'installing', progress: status.install?._tag === 'Running' ? status.install.progress : null }
  }
  if (status.engine.ok === false && status.engine.reason === 'engine_not_installed') return { kind: 'not-installed' }
  return { kind: 'settled' }
}

const CLASSES = {
  pane: {
    title: styles.messageTitle,
    text: styles.messageText,
    actions: styles.messageActions,
    button: styles.textButton,
  },
  settings: {
    title: 'text-xs text-foreground',
    text: 'text-xs text-muted-foreground',
    actions: 'flex items-center gap-2',
    button: 'rounded-md border border-border px-2.5 py-1 text-xs text-foreground',
  },
} as const

export function BrowserEngineInstall({
  initialReason,
  onReady,
  variant,
}: {
  readonly initialReason: BrowserEngineInstallReason
  readonly onReady: () => void
  readonly variant: 'pane' | 'settings'
}) {
  const queryClient = useQueryClient()
  const status = useQuery({
    queryKey: ['browser', 'status'],
    queryFn: getBrowserHostStatus,
    // The app's 30 s staleTime would skip the read on mount; this view needs its own answer.
    refetchOnMount: 'always',
    refetchInterval: (query) => (installRunning(query.state.data) ? POLL_MS : false),
  })
  // After a click, the view stays on installing until the status read after the request says otherwise.
  const [requesting, setRequesting] = useState(false)
  const [requestError, setRequestError] = useState<string | null>(null)
  const readyCalled = useRef(false)

  // Before this view's own first answer, a cached status (from Settings, say) may be stale.
  const fresh = status.data !== undefined && status.isFetchedAfterMount && !requesting
  const shown: Shown = fresh
    ? shownFrom(status.data!)
    : requesting || initialReason === 'engine_installing'
      ? { kind: 'installing', progress: null }
      : { kind: 'not-installed' }

  useEffect(() => {
    if (shown.kind !== 'settled' || readyCalled.current) return
    readyCalled.current = true
    onReady()
  }, [shown.kind, onReady])

  const install = () => {
    setRequestError(null)
    setRequesting(true)
    startBrowserEngineInstall()
      .then(() => queryClient.invalidateQueries({ queryKey: ['browser', 'status'] }))
      .then(
        () => setRequesting(false),
        (error: unknown) => {
          setRequesting(false)
          setRequestError(error instanceof Error ? error.message : String(error))
        },
      )
  }

  const classes = CLASSES[variant]
  if (shown.kind === 'installing') {
    return (
      <p className={classes.title} role="status">
        {`Installing the browser engine…${shown.progress === null ? '' : ` ${shown.progress}%`}`}
      </p>
    )
  }
  if (shown.kind === 'settled') return null
  const failed = fresh && status.data!.install?._tag === 'Failed' ? status.data!.install.message : null
  return (
    <>
      {variant === 'pane' ? <p className={classes.title}>The browser engine is not installed on this machine.</p> : null}
      {failed ? <p className={classes.text}>{failed}</p> : null}
      {requestError ? <p className={classes.text}>{requestError}</p> : null}
      <div className={classes.actions}>
        <button type="button" className={classes.button} onClick={install}>
          Install browser engine
        </button>
      </div>
    </>
  )
}
