/**
 * The new-tab page (PAN-6039 WI-20, FR-4, SPEC pane.newtab): shown over the stream while the tab
 * has no page. "This workspace" (an issue owner) or "This conversation" lists the owner's dev
 * servers, "Recent pages" the six latest history entries, and a quiet line says whether the
 * engine is ready. A row opens its URL in this tab.
 *
 * PAN-6045 (P9): below Recent pages, "Sign in faster: import cookies from {browser}" opens the
 * cookie-import wizard for this tab's profile, when import is allowed, a browser on the dashboard's
 * machine has a readable profile, the profile is not Incognito and it has had no import yet.
 */
import { INCOGNITO_BROWSER_PROFILE_ID, type BrowserCookieImportSourceList, type BrowserHistoryEntry, type BrowserTabOwner } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'
import { Cookie, Globe, Server } from 'lucide-react'

import { useBrowserDevServers } from '../../../../lib/browserDevServers'
import { listBrowserHistory } from '../../../../lib/browserHistoryApi'
import { getBrowserHostStatus } from '../../../../lib/browserTabsApi'
import { useCookieImportSources } from '../../../../lib/cookieImportApi'
import { useCookieImportWizard } from '../../../../lib/cookieImportWizardStore'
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
  const { servers } = useBrowserDevServers(owner)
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
        {owner.kind !== 'floating' ? (
          <section className={styles.section}>
            <h2 className={styles.eyebrow}>{owner.kind === 'issue' ? 'This workspace' : 'This conversation'}</h2>
            {servers.length === 0 ? (
              <p className={styles.empty}>No dev servers are running.</p>
            ) : (
              servers.map((server) => (
                <button key={server.url} type="button" className={styles.row} onClick={() => actions.navigate(server.url)} title={server.url}>
                  <Server size={14} className={styles.icon} aria-hidden="true" />
                  <span className={styles.rowTitle}>{server.label}</span>
                  <span className={styles.rowMeta}>{server.port === null ? hostOf(server.url) : `:${server.port}`}</span>
                </button>
              ))
            )}
          </section>
        ) : null}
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
