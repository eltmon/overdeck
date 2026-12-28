/**
 * What the browser pane says when it cannot show a page (PAN-6038, FR-12, NFR-4; PRD §6.6
 * Messages, whose copy is fixed there). Every state offers an action; none is a blank stream.
 * Failures mark one line with `--destructive` (SPEC "Conformance deltas").
 *
 * PAN-6047 (§5.10, SPEC state 18): a failed load of a linked tab names its machine. When the owner
 * is an issue whose workspace has Docker and the failed URL's host is one of its service, frontend
 * or API hosts, **Start the workspace stack** posts `/api/workspaces/:issueId/stack/start`, says
 * "Starting the workspace stack…" while it runs, then reloads the page.
 */
import type { BrowserExecutionHost, BrowserTabOwner } from '@overdeck/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import { closeBrowserTab, getBrowserHostStatus, loadBrowserTab, reopenBrowserTabOn } from '../../../../lib/browserTabsApi'
import { BROWSER_OPEN_TABS_KEY, useBrowserOpenTabs } from '../../../../lib/browserOpenTabsApi'
import { BrowserEngineInstall, type BrowserEngineInstallReason } from './BrowserEngineInstall'
import { BrowserOpenTabs } from './BrowserOpenTabs'
import { dashboardMutationJsonHeaders } from '../../../../lib/wsTransport'
import styles from './BrowserPane.module.css'
import { parseUrl } from '../../../../lib/parseUrl'

const ENGINE_MISSING = new Set(['engine_not_installed', 'driver_missing', 'executable_not_found'])
/** PAN-6336: reasons Overdeck fixes itself by installing the engine; the pane shows no command for them. */
const ENGINE_INSTALLABLE: ReadonlySet<string> = new Set<BrowserEngineInstallReason>(['engine_not_installed', 'engine_installing'])
const isInstallable = (reason: string): reason is BrowserEngineInstallReason => ENGINE_INSTALLABLE.has(reason)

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
  | { readonly kind: 'tab-unavailable'; readonly reason: string; readonly message: string; readonly fixCommand: string | null }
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
  /** PAN-6047: the tab's owner, for Start the workspace stack. */
  readonly owner?: BrowserTabOwner
  /** PAN-6047: where the tab browses from; a linked tab's failure names the machine. */
  readonly executionHost?: BrowserExecutionHost
  /** PAN-6047 §5.8: shows another tab in this pane (Open on this machine reopened the tab). */
  readonly onShowTab?: (tabId: string) => void
}

const hostOf = (url: string) => parseUrl(url)?.host || url

interface WorkspaceHosts {
  readonly hasDocker?: unknown
  readonly frontendUrl?: unknown
  readonly apiUrl?: unknown
  readonly services?: unknown
}

/** The hosts of a Docker workspace's service, frontend and API URLs; none without Docker. */
export function dockerWorkspaceHosts(body: WorkspaceHosts | null): ReadonlySet<string> {
  if (body === null || body.hasDocker !== true) return new Set()
  const services = Array.isArray(body.services) ? (body.services as ReadonlyArray<{ url?: unknown }>) : []
  const urls = [body.frontendUrl, body.apiUrl, ...services.map((service) => service.url)]
  return new Set(urls.flatMap((value) => (typeof value === 'string' && parseUrl(value) ? [parseUrl(value)!.host] : [])))
}

async function fetchWorkspace(issueId: string): Promise<WorkspaceHosts | null> {
  const response = await fetch(`/api/workspaces/${encodeURIComponent(issueId)}`, { credentials: 'include' })
  return response.ok ? ((await response.json().catch(() => null)) as WorkspaceHosts | null) : null
}

function StartStackButton({ issueId, url, onStarted }: { readonly issueId: string; readonly url: string; readonly onStarted: () => void }) {
  const workspace = useQuery({ queryKey: ['workspace', issueId, 'browser-stack-hosts'], queryFn: () => fetchWorkspace(issueId), staleTime: 15_000 })
  const [state, setState] = useState<{ readonly kind: 'idle' } | { readonly kind: 'starting' } | { readonly kind: 'failed'; readonly message: string }>({
    kind: 'idle',
  })
  if (!dockerWorkspaceHosts(workspace.data ?? null).has(hostOf(url))) return null
  const start = async () => {
    setState({ kind: 'starting' })
    try {
      const response = await fetch(`/api/workspaces/${encodeURIComponent(issueId)}/stack/start`, {
        method: 'POST',
        credentials: 'include',
        headers: await dashboardMutationJsonHeaders(),
      })
      const body = (await response.json().catch(() => ({}))) as { error?: unknown; message?: unknown }
      if (!response.ok) {
        const message = typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : `The server answered ${response.status}.`
        setState({ kind: 'failed', message })
        return
      }
      setState({ kind: 'idle' })
      onStarted()
    } catch (error) {
      setState({ kind: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return (
    <>
      <button type="button" className={styles.textButton} disabled={state.kind === 'starting'} onClick={() => void start()}>
        {state.kind === 'starting' ? 'Starting the workspace stack…' : 'Start the workspace stack'}
      </button>
      {state.kind === 'failed' ? <p className={styles.messageText}>{state.message}</p> : null}
    </>
  )
}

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

/** PAN-6047 §5.8: reopens a linked tab on this machine (also how a tab of an unlinked machine recovers). */
function OpenOnThisMachine({ tabId, onShowTab }: { readonly tabId: string; readonly onShowTab: ((tabId: string) => void) | undefined }) {
  const [failure, setFailure] = useState<string | null>(null)
  const open = () => {
    setFailure(null)
    reopenBrowserTabOn(tabId, { kind: 'local' }).then(
      (reopened) => onShowTab?.(reopened.tabId),
      (error: unknown) => setFailure(error instanceof Error ? error.message : String(error)),
    )
  }
  return (
    <>
      <button type="button" className={styles.textButton} onClick={open}>
        Open on this machine
      </button>
      {failure ? <p className={styles.messageText}>{failure}</p> : null}
    </>
  )
}

/** PAN-7711: the limit, with the list of open tabs. Closing one there opens this pane's tab. */
function TabLimitMessage({ maxTabs, onRetry }: { readonly maxTabs: number; readonly onRetry: () => void }) {
  const queryClient = useQueryClient()
  const { data } = useBrowserOpenTabs()
  const tryAgain = () => {
    void queryClient.invalidateQueries({ queryKey: BROWSER_OPEN_TABS_KEY })
    onRetry()
  }
  return (
    <div className={`${styles.message} ${styles.messageWithList}`}>
      <div role="alert">
        <p className={styles.messageTitle}>{maxTabs} browser tabs are open, the most this browser allows.</p>
        {data ? (
          <p className={styles.messageText}>
            {data.tabs.some((tab) => tab.closable)
              ? 'Close a tab and this one opens by itself.'
              : 'No open tab of finished work can be closed. Close one that you no longer need.'}
          </p>
        ) : null}
      </div>
      <BrowserOpenTabs onClosed={onRetry} />
      <div className={styles.messageActions}>
        <button type="button" className={styles.textButton} onClick={tryAgain}>
          Try again
        </button>
      </div>
    </div>
  )
}

export function BrowserPaneMessage({ state, tabId, onRetry, onReloadPage, onTabClosed, owner, executionHost, onShowTab }: BrowserPaneMessageProps) {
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
      if (isInstallable(state.reason)) {
        return (
          <div className={styles.message} role="alert">
            <BrowserEngineInstall initialReason={state.reason} onReady={onRetry} variant="pane" />
          </div>
        )
      }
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
          <p className={styles.messageFailure}>
            Can't reach {hostOf(state.url)}
            {executionHost?.kind === 'linked' ? ` on ${executionHost.label}` : ''}
          </p>
          <p className={styles.messageText}>{state.description}</p>
          <div className={styles.messageActions}>
            <button type="button" className={styles.textButton} onClick={onReloadPage}>
              Retry
            </button>
            {owner?.kind === 'issue' ? <StartStackButton issueId={owner.issueId} url={state.url} onStarted={onReloadPage} /> : null}
            {executionHost?.kind === 'linked' && tabId ? <OpenOnThisMachine tabId={tabId} onShowTab={onShowTab} /> : null}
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
      if (isInstallable(state.reason)) {
        return (
          <div className={styles.message} role="alert">
            <BrowserEngineInstall initialReason={state.reason} onReady={reloadTab} variant="pane" />
            <div className={styles.messageActions}>
              <button type="button" className={styles.textButton} onClick={closeTab}>
                Close tab
              </button>
            </div>
          </div>
        )
      }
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
      return <TabLimitMessage maxTabs={state.maxTabs} onRetry={onRetry} />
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
