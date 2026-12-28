/**
 * PAN-7711: the open tabs of all conversations and issues, in the server's order (tabs that can be
 * closed first). The tab-limit message shows the list without a tab, so `BrowserOpenTabs` does not
 * read the chrome context; `BrowserOpenTabsSheet` is the same list as a sheet in the pane, opened
 * from the ⋯ menu.
 *
 * Close asks first when the tab is in use. The server says what "in use" is; the list only names it.
 * The button for all tabs of finished work asks nothing: the server keeps a tab that is in use, and
 * History has the addresses of the others.
 */
import type { BrowserOpenTab, BrowserOpenTabs as OpenTabs, BrowserTabUse } from '@overdeck/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { BROWSER_OPEN_TABS_KEY, closeFinishedBrowserTabs, useBrowserOpenTabs } from '../../../../lib/browserOpenTabsApi'
import { BrowserTabsApiError, closeBrowserTab } from '../../../../lib/browserTabsApi'
import { useConfirm } from '../../../DialogProvider'
import { relativeTime, toEpoch } from '../../HomePane/timeline-utils'
import { useBrowserChromeContext } from './browserChromeContext'
import sheetStyles from './BrowserHistoryDialog.module.css'
import styles from './BrowserOpenTabs.module.css'
import paneStyles from './BrowserPane.module.css'

const USE_TEXT: Record<BrowserTabUse, string> = {
  screen: 'On a screen',
  agent: 'An agent uses it',
  loading: 'Loading',
  typing: 'Unsent text',
  audio: 'Playing sound',
  unknown: 'Could not be checked',
}

const titleOf = (tab: BrowserOpenTab): string => tab.title || (tab.url === null ? 'New tab' : URL.parse(tab.url)?.host || tab.url)

const ownerOf = ({ owner, ownerTitle }: BrowserOpenTab): string =>
  owner.kind === 'floating' ? 'No conversation or issue' : (ownerTitle ?? (owner.kind === 'issue' ? owner.issueId : owner.name))

const workOf = (tab: BrowserOpenTab, now: number): string => {
  if (tab.work === 'open') return 'open'
  if (tab.work === 'unknown') return 'state not known'
  const finished = tab.owner.kind === 'conversation' ? 'archived' : 'closed'
  return tab.finishedAt === null ? finished : `${finished} ${relativeTime(toEpoch(tab.finishedAt), now)}`
}

const tabCount = (count: number): string => `${count} ${count === 1 ? 'tab' : 'tabs'}`

const keptText = (closed: number, kept: number): string =>
  `Closed ${tabCount(closed)}. ${kept} ${kept === 1 ? 'is in use and stays open' : 'are in use and stay open'}.`

export interface BrowserOpenTabsProps {
  /** A tab was closed from the list, so there may be room for another one. */
  readonly onClosed?: () => void
}

export function BrowserOpenTabs({ onClosed }: BrowserOpenTabsProps) {
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const openTabs = useBrowserOpenTabs()
  const listRef = useRef<HTMLUListElement>(null)
  const [closing, setClosing] = useState<ReadonlySet<string>>(new Set())
  const [closingFinished, setClosingFinished] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  // A closed row goes away with its button, so the keyboard goes on at the row that takes its place.
  const focusRow = useRef<number | null>(null)
  useEffect(() => {
    if (focusRow.current === null) return
    const buttons = listRef.current?.querySelectorAll('button')
    // Never take the focus from where the person has moved it since.
    if (document.activeElement === document.body) buttons?.[Math.min(focusRow.current, buttons.length - 1)]?.focus()
    focusRow.current = null
  }, [openTabs.data])

  const close = async (tab: BrowserOpenTab, index: number) => {
    if (tab.use !== null) {
      const ok = await confirm({
        title: 'Close this tab?',
        message: `${USE_TEXT[tab.use]}. Closing it loses what is on the page.`,
        confirmLabel: 'Close tab',
        variant: 'destructive',
      })
      if (!ok) return
    }
    setFailure(null)
    setClosing((current) => new Set([...current, tab.tabId]))
    try {
      await closeBrowserTab(tab.tabId).catch((error: unknown) => {
        // A tab that is already gone is what the person asked for.
        if (!(error instanceof BrowserTabsApiError && error.status === 404)) throw error
      })
      focusRow.current = index
      queryClient.setQueryData<OpenTabs>(BROWSER_OPEN_TABS_KEY, (current) =>
        current ? { ...current, tabs: current.tabs.filter((other) => other.tabId !== tab.tabId) } : current,
      )
      void queryClient.invalidateQueries({ queryKey: BROWSER_OPEN_TABS_KEY })
      onClosed?.()
    } catch {
      setFailure(`“${titleOf(tab)}” could not be closed.`)
    } finally {
      setClosing((current) => new Set([...current].filter((id) => id !== tab.tabId)))
    }
  }

  const closeFinished = async (tabIds: readonly string[]) => {
    setFailure(null)
    setClosingFinished(true)
    try {
      const { closed, kept } = await closeFinishedBrowserTabs(tabIds)
      // A toast, because the limit message goes away as soon as there is room.
      if (kept.length > 0) toast(keptText(closed.length, kept.length))
      await queryClient.invalidateQueries({ queryKey: BROWSER_OPEN_TABS_KEY })
      if (closed.length > 0) onClosed?.()
    } catch {
      setFailure('The tabs of finished work could not be closed.')
    } finally {
      setClosingFinished(false)
    }
  }

  if (!openTabs.data) {
    return (
      <p className={styles.note} role="status">
        {openTabs.isError ? 'The list of open tabs could not be loaded.' : 'Loading the open tabs…'}
      </p>
    )
  }
  const now = openTabs.dataUpdatedAt
  const { tabs } = openTabs.data
  const closable = tabs.filter((tab) => tab.closable).map((tab) => tab.tabId)
  return (
    <div className={styles.root}>
      {closable.length > 0 ? (
        <div>
          <button type="button" className={paneStyles.textButton} disabled={closingFinished} onClick={() => void closeFinished(closable)}>
            Close the {tabCount(closable.length)} of finished work
          </button>
        </div>
      ) : null}
      {failure ? (
        <p className={styles.note} role="alert">
          {failure}
        </p>
      ) : null}
      {tabs.length === 0 ? <p className={styles.note}>No browser tabs are open.</p> : null}
      <ul ref={listRef} className={styles.list} aria-label="Open tabs">
        {tabs.map((tab, index) => (
          <li key={tab.tabId} className={styles.row}>
            <div className={styles.text} title={tab.url ?? undefined}>
              <div className={styles.line}>
                <span className={styles.title}>{titleOf(tab)}</span>
                <span className={styles.end}>opened {relativeTime(toEpoch(tab.openedAt), now)}</span>
              </div>
              <div className={styles.line}>
                <span className={styles.owner}>
                  <span className={styles.ownerTitle}>{ownerOf(tab)}</span>
                  <span className={styles.work}>&nbsp;· {workOf(tab, now)}</span>
                </span>
                {tab.use !== null ? <span className={`${styles.end} ${styles.use}`}>{USE_TEXT[tab.use]}</span> : null}
              </div>
            </div>
            <button
              type="button"
              className={paneStyles.iconButton}
              aria-label={`Close ${titleOf(tab)}`}
              title="Close tab"
              disabled={closing.has(tab.tabId)}
              onClick={() => void close(tab, index)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function BrowserOpenTabsSheet() {
  const { actions } = useBrowserChromeContext()
  return (
    <section className={sheetStyles.sheet} aria-label="Open tabs">
      <header className={styles.head}>
        <span className={sheetStyles.title}>Open tabs</span>
        <button type="button" className={paneStyles.iconButton} aria-label="Close open tabs" title="Close" onClick={() => actions.openPanel(null)}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      <div className={styles.sheetBody}>
        <BrowserOpenTabs />
      </div>
    </section>
  )
}
