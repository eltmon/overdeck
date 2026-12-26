/**
 * The new-tab page (PAN-6039 WI-20, FR-4, SPEC pane.newtab): shown over the stream while the tab
 * has no page. "This workspace" (an issue owner) or "This conversation" lists the owner's dev
 * servers, "Recent pages" the six latest history entries, and a quiet line says whether the
 * engine is ready. A row opens its URL in this tab.
 *
 * PAN-6045 (P9): below Recent pages, "Sign in faster: import cookies from {browser}" opens the
 * cookie-import wizard for this tab's profile, when import is allowed, a browser on the dashboard's
 * machine has a readable profile, the profile is not Incognito and it has had no import yet.
 *
 * PAN-6047 (WI-5, §5.10): dev-server rows come from port discovery. A linked machine's row starts
 * with the machine's label; a stopped row is muted; a stoppable row has a Stop button that asks
 * first and shows a refusal under the row. A row opens through `openDevServer` (D-24). Discovery
 * off, unsupported and unreachable machines each get a quiet line.
 */
import { INCOGNITO_BROWSER_PROFILE_ID, type BrowserCookieImportSourceList, type BrowserHistoryEntry, type BrowserTabOwner } from '@overdeck/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Cookie, Globe, Server } from 'lucide-react'
import { useState } from 'react'

import {
  BROWSER_DEV_SERVERS_KEY,
  openDevServer,
  stopBrowserDevServer,
  useBrowserDevServers,
  type BrowserDevServer,
} from '../../../../lib/browserDevServers'
import { listBrowserHistory } from '../../../../lib/browserHistoryApi'
import { getBrowserHostStatus } from '../../../../lib/browserTabsApi'
import { useCookieImportSources } from '../../../../lib/cookieImportApi'
import { useCookieImportWizard } from '../../../../lib/cookieImportWizardStore'
import { portForwardsBridge } from '../../../../lib/desktopBrowserBridge'
import { useConfirm } from '../../../DialogProvider'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserNewTabPage.module.css'

export const RECENT_PAGES_SHOWN = 6

const hostOf = (url: string) => URL.parse(url)?.host ?? url

/** "Chromium 153 · ready", or why the engine is not ready. */
export function engineLine(status: Awaited<ReturnType<typeof getBrowserHostStatus>> | undefined): string {
  if (!status) return 'Checking the browser engine…'
  if (!status.engine.ok) return `The browser engine is not ready: ${status.engine.message}`
  const major = status.engine.version?.match(/\d+/)?.[0]
  return `Chromium${major ? ` ${major}` : ''} · ready`
}

function RecentRow({ entry, onOpen }: { readonly entry: BrowserHistoryEntry; readonly onOpen: (url: string) => void }) {
  return (
    <button type="button" className={styles.row} onClick={() => onOpen(entry.url)} title={entry.url}>
      {entry.favicon ? <img src={entry.favicon} alt="" className={styles.favicon} /> : <Globe size={14} className={styles.icon} aria-hidden="true" />}
      <span className={styles.rowTitle}>{entry.title || hostOf(entry.url)}</span>
      <span className={styles.rowMeta}>{hostOf(entry.url)}</span>
    </button>
  )
}

export const DISCOVERY_OFF_LINE = 'Dev-server discovery is off (Settings → Browser → Network).'

const serverKey = (server: BrowserDevServer) => `${server.machine?.environmentId ?? 'local'}:${server.port ?? server.url}:${server.source}`

function StopButton({ server, onRefused }: { readonly server: BrowserDevServer; readonly onRefused: (message: string | null) => void }) {
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const { owner } = useBrowserChromeContext()
  const stop = async () => {
    const confirmed = await confirm({
      title: 'Stop dev server',
      message: `Stop ${server.label} (:${server.port ?? ''})? This ends its process group.`,
      confirmLabel: 'Stop',
      variant: 'destructive',
    })
    if (!confirmed) return
    onRefused(null)
    const result = await stopBrowserDevServer(server).catch((error: unknown) => ({
      ok: false as const,
      message: error instanceof Error ? error.message : String(error),
    }))
    if (!result.ok) onRefused(result.message)
    void queryClient.invalidateQueries({ queryKey: BROWSER_DEV_SERVERS_KEY }) // this owner's list and Home's card
  }
  return (
    <button type="button" className={styles.stop} onClick={() => void stop()}>
      Stop
    </button>
  )
}

function DevServerRow({ server }: { readonly server: BrowserDevServer }) {
  const { owner, snapshot, actions } = useBrowserChromeContext()
  const [refusal, setRefusal] = useState<string | null>(null)
  const stopped = server.status === 'stopped'
  const open = (event?: { readonly metaKey: boolean; readonly ctrlKey: boolean }) => {
    // PAN-6050 WI-19: Cmd/Ctrl-click forwards the port to this computer and opens the system browser.
    const forwards = portForwardsBridge()
    if (event && (event.metaKey || event.ctrlKey) && forwards && server.port !== null && !server.machine) {
      void forwards.forward(server.port).then((answer) => {
        if (!answer.ok) return setRefusal(answer.message)
        const target = new URL(server.url)
        void window.overdeckBridge?.openExternal(`http://localhost:${answer.forward.localPort}${target.pathname}${target.search}`)
      })
      return
    }
    void openDevServer(server, { owner, snapshot, navigate: actions.navigate, activateTab: actions.activateTab }).catch(
      (error: unknown) => setRefusal(error instanceof Error ? error.message : String(error)),
    )
  }
  return (
    <div className={styles.serverRow} data-dev-server-status={server.status}>
      <div className={styles.serverLine}>
        <button type="button" className={`${styles.row} ${stopped ? styles.isStopped : ''}`} onClick={(event) => open(event)} title={server.labelUrl ?? server.url}>
          <Server size={14} className={styles.icon} aria-hidden="true" />
          <span className={styles.rowTitle}>
            {server.machine ? <span className={styles.machine}>{server.machine.label} </span> : null}
            {server.label}
          </span>
          <span className={styles.rowMeta}>{server.port === null ? hostOf(server.url) : `:${server.port}`}</span>
          {stopped ? (
            <span className={styles.rowState}>stopped</span>
          ) : server.machine ? (
            <span className={styles.rowState}>running on {server.machine.label}</span>
          ) : null}
        </button>
        {server.stoppable && !stopped ? <StopButton server={server} onRefused={setRefusal} /> : null}
      </div>
      {refusal ? (
        <p className={styles.refusal} role="alert">
          {refusal}
        </p>
      ) : null}
    </div>
  )
}

function DevServerSection({ owner }: { readonly owner: BrowserTabOwner }) {
  const { servers, discovery, message, unreachable } = useBrowserDevServers(owner, { poll: true })
  return (
    <section className={styles.section}>
      <h2 className={styles.eyebrow}>{owner.kind === 'issue' ? 'This workspace' : 'This conversation'}</h2>
      {servers.length === 0 ? (
        <p className={styles.empty}>No dev servers are running.</p>
      ) : (
        servers.map((server) => <DevServerRow key={serverKey(server)} server={server} />)
      )}
      {discovery === 'off' ? <p className={styles.empty}>{DISCOVERY_OFF_LINE}</p> : null}
      {discovery === 'unsupported' && message ? <p className={styles.empty}>{message}</p> : null}
      {unreachable.map((machine) => (
        <p key={machine.environmentId} className={styles.empty}>
          {machine.label} did not answer.
        </p>
      ))}
    </section>
  )
}

/** The browser the import hint names, or null when the hint must not show for `profileId`. */
export function importHintBrowser(list: BrowserCookieImportSourceList | undefined, profileId: string | undefined): string | null {
  if (!list?.policy?.allowed || profileId === undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) return null
  if ((list.importedProfileIds ?? []).includes(profileId)) return null
  return (list.sources ?? []).find((source) => source.blocked === null && source.profiles.length > 0)?.name ?? null
}

function ImportHintRow({ profileId, owner }: { readonly profileId: string | undefined; readonly owner: BrowserTabOwner }) {
  const sources = useCookieImportSources(profileId !== undefined && profileId !== INCOGNITO_BROWSER_PROFILE_ID)
  const browser = importHintBrowser(sources.data, profileId)
  if (browser === null || profileId === undefined) return null
  return (
    <button
      type="button"
      className={styles.row}
      onClick={() => useCookieImportWizard.getState().open({ targetProfileId: profileId, opener: { owner } })}
    >
      <Cookie size={14} className={styles.icon} aria-hidden="true" />
      <span className={styles.rowTitle}>Sign in faster: import cookies from {browser}</span>
    </button>
  )
}

export function BrowserNewTabPage() {
  const { owner, actions, snapshot } = useBrowserChromeContext()
  const recent = useQuery({
    queryKey: ['browser', 'history', 'recent', RECENT_PAGES_SHOWN],
    queryFn: () => listBrowserHistory({ order: 'recent', limit: RECENT_PAGES_SHOWN }),
    staleTime: 15_000,
  })
  const status = useQuery({ queryKey: ['browser', 'status'], queryFn: getBrowserHostStatus, staleTime: 30_000 })
  const entries = recent.data?.entries ?? []
  return (
    <div className={styles.page} data-browser-newtab="">
      <div className={styles.column}>
        {owner.kind !== 'floating' ? <DevServerSection owner={owner} /> : null}
        <section className={styles.section}>
          <h2 className={styles.eyebrow}>Recent pages</h2>
          {entries.length === 0 ? (
            <p className={styles.empty}>Pages you visit appear here.</p>
          ) : (
            entries.map((entry) => <RecentRow key={entry.entryId} entry={entry} onOpen={actions.navigate} />)
          )}
        </section>
        <ImportHintRow profileId={snapshot?.profileId} owner={owner} />
        <p className={styles.engine} role="status">
          {engineLine(status.data)}
        </p>
      </div>
    </div>
  )
}
