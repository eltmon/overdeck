// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/browser-pane/assemble-chrome/address-bar/browser-address-bar-suggestions.ts @ c74bba1b32dcd616da65d19526589d3d52e2afdb
/**
 * The omnibox's suggestion rows (PAN-6039 WI-21, FR-2, ORCA-44). Follows the order and the
 * 8-row cap of Orca's address-bar suggestions without its code: the history entry the typed text
 * completes to (inline completion), "Switch to tab" rows for the owner's other tabs that match,
 * matching history, matching dev servers, and one search row, always last. PAN-6052 adds up to 3
 * local documents of the owner's workspace (ORCA-44) just before the search row.
 *
 * PAN-6047 (§5.10): a dev-server row's hint is `Dev server · <machine> · :<port>` for a linked
 * machine's server and `Dev server · :<port>` otherwise; stopped servers are not suggested.
 */
import {
  BROWSER_DOCUMENT_EXTENSIONS,
  BROWSER_OMNIBOX_MAX_SUGGESTIONS,
  type BrowserHistoryEntry,
  type BrowserSearchEngine,
  type BrowserTabSnapshot,
} from '@overdeck/contracts'

import { devServerOpenUrl, type BrowserDevServer } from '../../../../lib/browserDevServers'

export type OmniboxRow =
  | { readonly kind: 'inline'; readonly url: string; readonly title: string; readonly completion: string; readonly entryId: string; readonly favicon: string | null }
  | { readonly kind: 'switch'; readonly url: string; readonly title: string; readonly tabId: string; readonly favicon: string | null }
  | { readonly kind: 'history'; readonly url: string; readonly title: string; readonly entryId: string; readonly favicon: string | null }
  | { readonly kind: 'server'; readonly url: string; readonly title: string; readonly hint: string; readonly server: BrowserDevServer }
  | { readonly kind: 'document'; readonly url: string; readonly title: string }
  | { readonly kind: 'search'; readonly url: string; readonly title: string }

export const SEARCH_ENGINE_LABELS: Readonly<Record<BrowserSearchEngine, string>> = {
  duckduckgo: 'DuckDuckGo',
  google: 'Google',
  bing: 'Bing',
  brave: 'Brave',
  kagi: 'Kagi',
  ecosia: 'Ecosia',
  custom: 'the web',
}

/** A URL as people type it: no scheme, no leading `www.`. */
const typedForm = (url: string) => url.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').replace(/^www\./i, '')

/**
 * The text an inline completion fills the field with: the typed text plus the rest of the first
 * history URL that starts with it (scheme and `www.` ignored), or null.
 */
export function inlineCompletion(text: string, history: readonly BrowserHistoryEntry[]): { readonly completion: string; readonly entry: BrowserHistoryEntry } | null {
  const typed = text.trim()
  if (typed === '' || /\s/.test(typed)) return null
  const lower = typed.toLowerCase()
  for (const entry of history) {
    const form = typedForm(entry.url)
    if (form.toLowerCase().startsWith(lower) && form.length > typed.length) {
      return { completion: typed + form.slice(typed.length).replace(/\/$/, ''), entry }
    }
  }
  return null
}

/** "Dev server · laptop · :3000" for a linked machine's server, "Dev server · :3000" otherwise. */
export function devServerHint(server: BrowserDevServer): string {
  const port = server.port === null ? (URL.parse(server.url)?.host ?? server.url) : `:${server.port}`
  return server.machine ? `Dev server · ${server.machine.label} · ${port}` : `Dev server · ${port}`
}

const matches = (needle: string, ...fields: readonly string[]) => fields.some((field) => field.toLowerCase().includes(needle))

const tabUrl = (tab: BrowserTabSnapshot) => (tab.navStatus._tag === 'Idle' ? null : tab.navStatus.url)

export interface OmniboxInput {
  readonly text: string
  readonly history: readonly BrowserHistoryEntry[]
  readonly ownerTabs: readonly BrowserTabSnapshot[]
  readonly shownTabId: string | null
  readonly devServers: readonly BrowserDevServer[]
  readonly searchEngine: BrowserSearchEngine
  /** The search URL for the typed text (resolveAddressInput with the configured template). */
  readonly searchUrl: string
  /** PAN-6052: workspace files matching the text (explorer search), and the workspace's absolute path. */
  readonly documents?: { readonly rootPath: string; readonly paths: readonly string[] }
}

/** Most document rows the omnibox shows. */
export const OMNIBOX_DOCUMENT_ROWS = 3

const isDocumentPath = (path: string) => (BROWSER_DOCUMENT_EXTENSIONS as readonly string[]).some((extension) => path.toLowerCase().endsWith(extension))

/** The `file:///` address of `path` under `rootPath` (both `/`-separated). */
export function documentRowAddress(rootPath: string, path: string): string {
  const absolute = `${rootPath.replace(/\\/g, '/').replace(/\/$/, '')}/${path}`
  const segments = absolute.split('/').map((segment, index) => (index === 0 && /^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
  const joined = segments.join('/')
  return joined.startsWith('/') ? `file://${joined}` : `file:///${joined}`
}

export function buildOmniboxSuggestions(input: OmniboxInput): OmniboxRow[] {
  const typed = input.text.trim()
  if (typed === '') return []
  const needle = typed.toLowerCase()
  const rows: OmniboxRow[] = []
  const seen = new Set<string>()
  const add = (row: OmniboxRow) => {
    if (seen.has(row.url)) return
    seen.add(row.url)
    rows.push(row)
  }
  const inline = inlineCompletion(typed, input.history)
  if (inline) {
    add({ kind: 'inline', url: inline.entry.url, title: inline.entry.title, completion: inline.completion, entryId: inline.entry.entryId, favicon: inline.entry.favicon })
  }
  for (const tab of input.ownerTabs) {
    const url = tabUrl(tab)
    if (tab.tabId === input.shownTabId || url === null) continue
    const title = tab.navStatus._tag === 'Idle' ? '' : tab.navStatus.title
    if (matches(needle, url, title)) add({ kind: 'switch', url, title, tabId: tab.tabId, favicon: tab.favicon ?? null })
  }
  for (const entry of input.history) {
    if (matches(needle, entry.url, entry.title)) add({ kind: 'history', url: entry.url, title: entry.title, entryId: entry.entryId, favicon: entry.favicon })
  }
  for (const server of input.devServers) {
    if (server.status === 'stopped') continue
    const url = devServerOpenUrl(server)
    if (matches(needle, url, server.url, server.label, server.machine?.label ?? '')) {
      add({ kind: 'server', url, title: server.label, hint: devServerHint(server), server })
    }
  }
  const documents = (input.documents?.paths ?? [])
    .filter(isDocumentPath)
    .slice(0, OMNIBOX_DOCUMENT_ROWS)
    .map((path): OmniboxRow => ({ kind: 'document', url: documentRowAddress(input.documents!.rootPath, path), title: path }))
  // One slot is the search row's, always last; document rows keep theirs just before it.
  const kept = rows.slice(0, BROWSER_OMNIBOX_MAX_SUGGESTIONS - 1 - documents.length)
  kept.push(...documents)
  kept.push({ kind: 'search', url: input.searchUrl, title: `Search ${SEARCH_ENGINE_LABELS[input.searchEngine]} for “${typed}”` })
  return kept
}
