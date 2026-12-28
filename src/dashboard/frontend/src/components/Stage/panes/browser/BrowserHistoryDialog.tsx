/**
 * Browser history (PAN-6039 WI-27, FR-3, SPEC pane.history): a sheet in the pane (not a modal: it
 * scrolls a long list beside the page) with a search box, groups Today / Yesterday / Earlier, and
 * rows of favicon, title, host and time. A row opens its page; × removes it and offers Undo for
 * 6 s; Clear history asks first. More rows load as the list scrolls to its end.
 *
 * PAN-7711: above the days, the tabs of this conversation or issue that Overdeck closed. A row
 * reopens its tab in the same profile and on the same machine, and leaves the list once it is open.
 */
import type { BrowserClosedTab, BrowserHistoryEntry, BrowserHistoryPage } from '@overdeck/contracts'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Globe, X } from 'lucide-react'
import { useEffect, useState } from 'react'

import {
  clearBrowserHistory,
  listBrowserHistory,
  listClosedBrowserTabs,
  removeBrowserHistoryEntry,
  removeClosedBrowserTab,
  restoreBrowserHistoryEntry,
} from '../../../../lib/browserHistoryApi'
import { useConfirm } from '../../../DialogProvider'
import { relativeTime, toEpoch } from '../../HomePane/timeline-utils'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserHistoryDialog.module.css'
import paneStyles from './BrowserPane.module.css'

export const UNDO_MS = 6_000
const SEARCH_DEBOUNCE_MS = 200
const PAGE_SIZE = 50

type Group = 'Today' | 'Yesterday' | 'Earlier'

/** Which day group a visit belongs to, by the viewer's local date. */
export function historyGroup(iso: string, now: Date = new Date()): Group {
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const visited = day(new Date(iso))
  const today = day(now)
  if (visited >= today) return 'Today'
  return visited >= today - 86_400_000 ? 'Yesterday' : 'Earlier'
}

const hostOf = (url: string) => URL.parse(url)?.host ?? url
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function BrowserHistoryDialog() {
  const { actions, owner } = useBrowserChromeContext()
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [undo, setUndo] = useState<BrowserHistoryEntry | null>(null)
  const [cleared, setCleared] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text])
  useEffect(() => {
    if (undo === null) return
    const timer = setTimeout(() => setUndo(null), UNDO_MS)
    return () => clearTimeout(timer)
  }, [undo])

  const pages = useInfiniteQuery({
    queryKey: ['browser', 'history', 'sheet', q],
    queryFn: ({ pageParam }) => listBrowserHistory({ order: 'recent', limit: PAGE_SIZE, ...(q ? { q } : {}), ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: BrowserHistoryPage) => last.nextCursor,
  })
  const closed = useQuery({
    queryKey: ['browser', 'history', 'closed', owner],
    queryFn: () => listClosedBrowserTabs(owner),
    enabled: owner.kind !== 'floating',
  })
  const wanted = q.toLowerCase()
  const closedTabs = cleared ? [] : (closed.data ?? []).filter((tab) => `${tab.url}\n${tab.title}`.toLowerCase().includes(wanted))
  const entries = cleared ? [] : (pages.data?.pages ?? []).flatMap((page) => page.entries).filter((entry) => !hidden.has(entry.entryId))
  const groups = (['Today', 'Yesterday', 'Earlier'] as const)
    .map((group) => ({ group, rows: entries.filter((entry) => historyGroup(entry.lastVisitedAt) === group) }))
    .filter(({ rows }) => rows.length > 0)

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['browser', 'history'] })

  const remove = (entry: BrowserHistoryEntry) => {
    setHidden((current) => new Set([...current, entry.entryId]))
    void removeBrowserHistoryEntry(entry.entryId).then(() => setUndo(entry), () => undefined)
  }

  const restore = () => {
    if (!undo) return
    const entry = undo
    setUndo(null)
    void restoreBrowserHistoryEntry(entry).then(() => {
      setHidden((current) => new Set([...current].filter((id) => id !== entry.entryId)))
      void refresh()
    })
  }

  const removeClosed = (tab: BrowserClosedTab) => void removeClosedBrowserTab(tab.closedTabId).then(refresh, () => undefined)

  const clear = async () => {
    const ok = await confirm({
      title: 'Clear browser history?',
      message: 'This removes every page in browser history, for every project. It cannot be undone.',
      confirmLabel: 'Clear history',
      variant: 'destructive',
    })
    if (!ok) return
    await clearBrowserHistory()
    setCleared(true)
    void refresh()
  }

  return (
    <section className={styles.sheet} aria-label="History">
      <header className={styles.head}>
        <span className={styles.title}>History</span>
        <input
          className={styles.search}
          aria-label="Search history"
          placeholder="Search history"
          value={text}
          onChange={(event) => {
            setCleared(false)
            setText(event.target.value)
          }}
        />
        <button type="button" className={styles.clear} onClick={() => void clear()}>
          Clear history
        </button>
        <button type="button" className={paneStyles.iconButton} aria-label="Close history" title="Close" onClick={() => actions.openPanel(null)}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      <div
        className={styles.list}
        onScroll={(event) => {
          const list = event.currentTarget
          if (list.scrollTop + list.clientHeight >= list.scrollHeight - 40 && pages.hasNextPage && !pages.isFetchingNextPage) {
            void pages.fetchNextPage()
          }
        }}
      >
        {closedTabs.length > 0 ? (
          <div role="group" aria-label="Tabs that Overdeck closed">
            <h3 className={styles.group}>Tabs that Overdeck closed</h3>
            {closedTabs.map((tab) => (
              <div key={tab.closedTabId} className={styles.row}>
                <button
                  type="button"
                  className={styles.open}
                  title={tab.url}
                  onClick={() => {
                    actions.newTab(tab.url, { profileId: tab.profileId, executionHost: tab.executionHost, onOpened: () => removeClosed(tab) })
                    actions.openPanel(null)
                  }}
                >
                  <Globe size={14} className={styles.icon} aria-hidden="true" />
                  <span className={styles.rowTitle}>{tab.title || hostOf(tab.url)}</span>
                  <span className={styles.host}>{hostOf(tab.url)}</span>
                  <span className={styles.time}>{relativeTime(toEpoch(tab.closedAt), closed.dataUpdatedAt)}</span>
                </button>
                <button type="button" className={styles.remove} aria-label={`Remove ${tab.title || tab.url}`} title="Remove from this list" onClick={() => removeClosed(tab)}>
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {groups.length === 0 && closedTabs.length === 0 ? <p className={styles.empty}>{q ? 'No pages match.' : 'No browser history yet.'}</p> : null}
        {groups.map(({ group, rows }) => (
          <div key={group} role="group" aria-label={group}>
            <h3 className={styles.group}>{group}</h3>
            {rows.map((entry) => (
              <div key={entry.entryId} className={styles.row}>
                <button
                  type="button"
                  className={styles.open}
                  title={entry.url}
                  onClick={() => {
                    actions.navigate(entry.url)
                    actions.openPanel(null)
                  }}
                >
                  {entry.favicon ? <img src={entry.favicon} alt="" className={styles.favicon} /> : <Globe size={14} className={styles.icon} aria-hidden="true" />}
                  <span className={styles.rowTitle}>{entry.title || hostOf(entry.url)}</span>
                  <span className={styles.host}>{hostOf(entry.url)}</span>
                  <span className={styles.time}>{timeOf(entry.lastVisitedAt)}</span>
                </button>
                <button type="button" className={styles.remove} aria-label={`Remove ${entry.title || entry.url}`} title="Remove from history" onClick={() => remove(entry)}>
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        ))}
      </div>
      {undo ? (
        <div className={styles.undo} role="status">
          Removed ·{' '}
          <button type="button" className={styles.undoButton} onClick={restore}>
            Undo
          </button>
        </div>
      ) : null}
    </section>
  )
}
