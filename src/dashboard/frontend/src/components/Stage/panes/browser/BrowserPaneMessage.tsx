/**
 * What the browser pane says when it cannot show a page (PAN-6038, FR-12, NFR-4; PRD §6.6
 * Messages, whose copy is fixed there). Every state offers an action; none is a blank stream.
 * Failures mark one line with `--destructive` (SPEC "Conformance deltas").
 */
import { useState } from 'react'

import { closeBrowserTab, getBrowserHostStatus, loadBrowserTab } from '../../../../lib/browserTabsApi'
import styles from './BrowserPane.module.css'

const ENGINE_MISSING = new Set(['engine_not_installed', 'driver_missing', 'executable_not_found'])

export type BrowserPaneMessageState =
  | {
      readonly kind: 'unavailable'
      readonly reason: string
      readonly message: string
      readonly fixCommand: string | null
      readonly libraries?: readonly string[]
    }
  | { readonly kind: 'load-failed'; readonly url: string; readonly description: string }
  | { readonly kind: 'crashed'; readonly crashCount: number }
  | { readonly kind: 'tab-unavailable'; readonly message: string; readonly fixCommand: string | null }
  | { readonly kind: 'tab-limit'; readonly maxTabs: number }
  | { readonly kind: 'reconnecting' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'failed'; readonly message: string }

export interface BrowserPaneMessageProps {
  readonly state: BrowserPaneMessageState
  /** The tab the message is about, for Reload and Close tab. */
  readonly tabId: string | null
  /** The engine looks ready again (Check again) or the person asked to retry. */
  readonly onRetry: () => void
  /** Retry of a failed load: the stream's `reload`. */
  readonly onReloadPage: () => void
  /** The tab was closed from the message. */
  readonly onTabClosed: () => void
}

const hostOf = (url: string) => URL.parse(url)?.host || url

function FixCommand({ command }: { readonly command: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className={styles.fixCommand}>
      <code>{command}</code>
      <button
        type="button"
        className={styles.textButton}
        onClick={() => {
          void navigator.clipboard?.writeText(command).then(() => setCopied(true), () => setCopied(false))
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

export function BrowserPaneMessage({ state, tabId, onRetry, onReloadPage, onTabClosed }: BrowserPaneMessageProps) {
  const [checking, setChecking] = useState(false)
  const [stillMissing, setStillMissing] = useState<string | null>(null)

  const checkAgain = () => {
    setChecking(true)
    getBrowserHostStatus().then(
      (status) => {
        setChecking(false)
        if (status.engine.ok) onRetry()
        else setStillMissing(status.engine.message)
      },
      (error: unknown) => {
        setChecking(false)
        setStillMissing(error instanceof Error ? error.message : 'Could not read the browser status.')
      },
    )
  }
  const reloadTab = () => {
    if (tabId) void loadBrowserTab(tabId).then(onRetry, onRetry)
  }
  const closeTab = () => {
    if (tabId) void closeBrowserTab(tabId).then(onTabClosed, onTabClosed)
  }

  switch (state.kind) {
    case 'unavailable': {
      const missing = ENGINE_MISSING.has(state.reason)
      return (
        <div className={styles.message} role="alert">
          <p className={styles.messageTitle}>{missing ? 'The browser engine is not installed on this machine.' : state.message}</p>
          {state.libraries?.length ? <p className={styles.messageText}>Missing libraries: {state.libraries.join(', ')}</p> : null}
          {state.fixCommand ? <FixCommand command={state.fixCommand} /> : null}
          {stillMissing ? <p className={styles.messageText}>{stillMissing}</p> : null}
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} disabled={checking} onClick={checkAgain}>
              {checking ? 'Checking…' : 'Check again'}
            </button>
          </div>
        </div>
      )
    }
    case 'load-failed':
      return (
        <div className={styles.message} role="alert">
          <p className={styles.messageFailure}>Can't reach {hostOf(state.url)}</p>
          <p className={styles.messageText}>{state.description}</p>
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={onReloadPage}>
              Retry
            </button>
          </div>
        </div>
      )
    case 'crashed':
      return (
        <div className={styles.message} role="alert">
          <p className={styles.messageFailure}>
            This page crashed {state.crashCount} {state.crashCount === 1 ? 'time' : 'times'}.
          </p>
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={reloadTab}>
              Reload
            </button>
            <button type="button" className={styles.textButton} onClick={closeTab}>
              Close tab
            </button>
          </div>
        </div>
      )
    case 'tab-unavailable':
      return (
        <div className={styles.message} role="alert">
          <p className={styles.messageFailure}>{state.message}</p>
          {state.fixCommand ? <FixCommand command={state.fixCommand} /> : null}
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={reloadTab}>
              Reload
            </button>
            <button type="button" className={styles.textButton} onClick={closeTab}>
              Close tab
            </button>
          </div>
        </div>
      )
    case 'tab-limit':
      return (
        <div className={styles.message} role="alert">
          <p className={styles.messageTitle}>
            {state.maxTabs} browser tabs are open, the most this browser allows. Close a tab in another browser pane, then try again.
          </p>
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={onRetry}>
              Try again
            </button>
          </div>
        </div>
      )
    case 'reconnecting':
      return (
        <div className={styles.reconnecting} role="status">
          Reconnecting to the browser…
        </div>
      )
    case 'unauthorized':
      return (
        <div className={styles.message} role="alert">
          <p className={styles.messageTitle}>Your dashboard session ended. Reload the dashboard to sign in again.</p>
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={() => window.location.reload()}>
              Reload the dashboard
            </button>
          </div>
        </div>
      )
    case 'closed':
      return (
        <div className={styles.message} role="status">
          <p className={styles.messageTitle}>This browser tab was closed.</p>
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={onRetry}>
              Open a new tab
            </button>
          </div>
        </div>
      )
    case 'failed':
      return (
        <div className={styles.message} role="alert">
          <p className={styles.messageFailure}>{state.message}</p>
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={onRetry}>
              Try again
            </button>
          </div>
        </div>
      )
  }
}
