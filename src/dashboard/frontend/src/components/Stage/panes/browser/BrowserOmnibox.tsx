/**
 * The omnibox (PAN-6039 WI-21, FR-2, SPEC pane.omnibox): the page's host as a quiet chip until
 * focused, the full URL when focused. Typing lists up to 8 suggestions (browserOmniboxSuggestions):
 * the history entry the text completes to, "Switch to tab", history (frequent first, asked 120 ms
 * after typing stops), dev servers, and a search row. ↑/↓ move, Enter opens (the highlighted row,
 * else the text: a URL, or a search with the configured engine), Tab takes the inline completion,
 * Escape leaves. A history row can be removed. A bar runs under the field while the page loads.
 * Disabled unless this viewer controls the tab. PAN-6052: on a local document the field shows its
 * `file:///` address, and an issue workspace's matching .html/.htm/.pdf/.svg files are rows.
 * PAN-6046: the key icon reopens a pending save-password offer (BrowserPasswordKeyButton).
 */
import {
  resolveAddressInput,
  resolveSearchUrlTemplate,
  type BrowserHistoryEntry,
} from '@overdeck/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRightLeft, Clock, FileText, Search, Server, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { openDevServer, useBrowserDevServers } from '../../../../lib/browserDevServers'
import { listBrowserHistory, removeBrowserHistoryEntry } from '../../../../lib/browserHistoryApi'
import { listDir, searchFiles } from '../../../explorer/explorer-rpc'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserOmnibox.module.css'
import { BrowserPasswordKeyButton } from './passwords/BrowserPasswordKeyButton'
import { buildOmniboxSuggestions, type OmniboxRow } from './browserOmniboxSuggestions'

export const OMNIBOX_HISTORY_DEBOUNCE_MS = 120
const HISTORY_ROWS = 6
const DEFAULT_SEARCH = { searchEngine: 'duckduckgo', customSearchUrl: '' } as const

const hostOf = (url: string) => URL.parse(url)?.host ?? url
const optionId = (index: number) => `browser-omnibox-suggestion-${index}`

function RowIcon({ row }: { readonly row: OmniboxRow }) {
  if ((row.kind === 'inline' || row.kind === 'switch' || row.kind === 'history') && row.favicon) {
    return <img src={row.favicon} alt="" className={styles.favicon} />
  }
  const Icon =
    row.kind === 'switch'
      ? ArrowRightLeft
      : row.kind === 'history' || row.kind === 'inline'
        ? Clock
        : row.kind === 'server'
          ? Server
          : row.kind === 'document'
            ? FileText
            : Search
  return <Icon size={14} className={styles.rowIcon} aria-hidden="true" />
}

export function BrowserOmnibox() {
  const { snapshot, canOperate, ownerTabs, tabId, owner, settings, documentPage, ui, actions } = useBrowserChromeContext()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [focused, setFocused] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [highlight, setHighlight] = useState<number | null>(null)
  const [query, setQuery] = useState('')
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set())
  const queryClient = useQueryClient()

  // PAN-6047 D-13: polled only while the suggestions are open.
  const { servers } = useBrowserDevServers(owner, { poll: draft !== null })

  // PAN-6052 (D-13): a document page shows its file address, never its grant URL.
  const url = documentPage ? documentPage.address : !snapshot || snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.url
  const loading = snapshot?.navStatus._tag === 'Loading'
  const text = draft ?? ''

  // History is asked for once typing pauses.
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), OMNIBOX_HISTORY_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text])
  const history = useQuery({
    queryKey: ['browser', 'history', 'omnibox', query],
    queryFn: () => listBrowserHistory({ q: query, order: 'frequent', limit: HISTORY_ROWS }),
    enabled: query !== '',
    staleTime: 10_000,
  })
  // PAN-6052 (ORCA-44): files of the issue's workspace, as file:/// rows.
  const rootId = owner.kind === 'issue' ? `issue:${owner.issueId}` : null
  const root = useQuery({
    queryKey: ['explorer', 'root-path', rootId],
    queryFn: async () => (await listDir(rootId!, '')).absPath,
    enabled: rootId !== null && query !== '',
    staleTime: 60_000,
  })
  const documentSearch = useQuery({
    queryKey: ['browser', 'omnibox-documents', rootId, query],
    queryFn: async () => (await searchFiles(rootId!, query, 50)).paths,
    enabled: rootId !== null && query !== '',
    staleTime: 10_000,
  })

  // Another part of the pane (a shortcut, the menu) asks for the field.
  useEffect(() => {
    if (ui.omniboxFocusToken === 0) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [ui.omniboxFocusToken])

  const template = resolveSearchUrlTemplate(settings ?? DEFAULT_SEARCH)
  const entries: readonly BrowserHistoryEntry[] = (history.data?.entries ?? []).filter((entry) => !removed.has(entry.entryId))
  const rows =
    draft === null
      ? []
      : buildOmniboxSuggestions({
          text,
          history: entries,
          ownerTabs,
          shownTabId: tabId,
          devServers: servers,
          searchEngine: settings?.searchEngine ?? 'duckduckgo',
          searchUrl: resolveAddressInput(`?${text.trim()}`, template).url,
          ...(root.data && documentSearch.data ? { documents: { rootPath: root.data, paths: documentSearch.data } } : {}),
        })
  // The inline completion is chosen by default, as a browser's address bar does.
  const active = highlight ?? (rows[0]?.kind === 'inline' ? 0 : null)

  const leave = () => {
    setDraft(null)
    setHighlight(null)
    inputRef.current?.blur()
  }

  const choose = (row: OmniboxRow) => {
    if (row.kind === 'switch') actions.activateTab(row.tabId)
    // PAN-6047 D-24: a server opens on its own machine.
    else if (row.kind === 'server') void openDevServer(row.server, { owner, snapshot, navigate: actions.navigate, activateTab: actions.activateTab }).catch(() => undefined)
    else actions.navigate(row.url)
    leave()
  }

  const remove = (entryId: string) => {
    setRemoved((current) => new Set([...current, entryId]))
    void removeBrowserHistoryEntry(entryId).then(() => queryClient.invalidateQueries({ queryKey: ['browser', 'history'] }), () => undefined)
  }

  return (
    <div className={styles.omnibox}>
      <div className={styles.field}>
        <input
          ref={inputRef}
          className={styles.input}
          aria-label="Address"
          role="combobox"
          aria-expanded={rows.length > 0}
          aria-controls="browser-omnibox-suggestions"
          spellCheck={false}
          autoComplete="off"
          disabled={!canOperate}
          value={focused ? (draft ?? url) : documentPage ? documentPage.address : hostOf(url)}
          placeholder="Search or type a URL"
          onFocus={(event) => {
            setFocused(true)
            event.currentTarget.select()
          }}
          onBlur={() => {
            setFocused(false)
            setDraft(null)
            setHighlight(null)
          }}
          onChange={(event) => {
            setDraft(event.target.value)
            setHighlight(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              leave()
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              if (rows.length === 0) return
              event.preventDefault()
              const step = event.key === 'ArrowDown' ? 1 : -1
              setHighlight(((active ?? -1) + step + rows.length) % rows.length)
            } else if (event.key === 'Tab' && rows[0]?.kind === 'inline') {
              event.preventDefault()
              setDraft(rows[0].completion)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              const row = active === null ? undefined : rows[active]
              if (row) return choose(row)
              const typed = (draft ?? url).trim()
              if (typed) actions.navigate(typed)
              leave()
            }
          }}
        />
        {loading ? <div className={styles.loadBar} role="progressbar" aria-label="Loading" /> : null}
        <BrowserPasswordKeyButton />
      </div>
      {focused && rows.length > 0 ? (
        <div className={styles.list}>
          {/* The list owns its options by id, so each can stand beside its remove button (PAN-8429). */}
          <div id="browser-omnibox-suggestions" role="listbox" aria-label="Suggestions" aria-owns={rows.map((_, index) => optionId(index)).join(' ')} />
          {rows.map((row, index) => (
            <div
              key={`${row.kind}:${row.url}`}
              className={index === active ? `${styles.row} ${styles.active}` : styles.row}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(row)}
            >
              <div role="option" id={optionId(index)} aria-selected={index === active} className={styles.option}>
                <RowIcon row={row} />
                <span className={styles.rowTitle}>
                  {row.kind === 'switch' ? `Switch to tab: ${row.title || hostOf(row.url)}` : row.kind === 'search' || row.kind === 'server' ? row.title : row.title || hostOf(row.url)}
                </span>
                {row.kind !== 'search' ? (
                  <span className={styles.rowUrl}>{row.kind === 'inline' ? row.completion : row.kind === 'server' ? row.hint : row.url}</span>
                ) : null}
              </div>
              {row.kind === 'history' || row.kind === 'inline' ? (
                <button
                  type="button"
                  className={styles.remove}
                  aria-label={`Remove ${row.url} from history`}
                  title="Remove from history"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation()
                    remove(row.entryId)
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
