// Where a wiki's data comes from (PAN-6388, D11). WikiView reads pages, the
// index and search results only through a WikiSource, so it stays reusable by
// a standalone viewer. The dashboard's source is backed by the explorer RPCs.

import type { WikiIndexResult } from '@overdeck/contracts'

import { readFile, searchContent } from '../explorer/explorer-rpc'
import { subscribeExplorerWatch } from '../explorer/watch/explorer-watch-hub'
import { wikiIndex } from './wiki-rpc'
import { toExplorerPath, toWikiPath } from './wikiModel'

export interface WikiSearchHit {
  path: string
  line: number
  preview: string
}

/** Where a wiki's data comes from (PAN-6388 D11). The dashboard's is backed by the explorer RPCs. */
export interface WikiSource {
  /** Stable identity for query keys. */
  key: string
  index(): Promise<WikiIndexResult>
  /** The text of a page or other text file of the wiki; rejects when it cannot be read as text. */
  readPage(wikiPath: string): Promise<string>
  /** Matches in the wiki's Markdown files, at most 50; paths are wiki paths. */
  search(query: string): Promise<WikiSearchHit[]>
  /** The location the Markdown renderer resolves a page's links and images against. Return undefined only when relative links, images and diagrams may stay inert. */
  docLocation(wikiPath: string): { rootId: string; path: string } | undefined
  /** Call `onChange` when a file of the wiki changes. Returns an unsubscribe function. */
  subscribe(onChange: () => void): () => void
}

const MARKDOWN_FILE = /\.(md|mdx|markdown)$/i
const SEARCH_LIMIT = 200
const MAX_HITS = 50

// One source per (root, base path): the wiki tab keys its change subscription
// on the source's identity.
const sources = new Map<string, WikiSource>()

export function explorerWikiSource(rootId: string, basePath: string): WikiSource {
  const key = `${rootId}\u0000${basePath}`
  const cached = sources.get(key)
  if (cached) return cached

  const inside = (path: string | undefined): boolean => path !== undefined && toWikiPath(basePath, path) !== null

  const source: WikiSource = {
    key,
    index: () => wikiIndex(rootId, basePath),
    readPage: async (wikiPath) => {
      const result = await readFile(rootId, toExplorerPath(basePath, wikiPath))
      if (result.kind !== 'text') throw new Error('This file cannot be shown as a page.')
      return result.text ?? ''
    },
    search: async (query) => {
      if (query.trim() === '') return []
      const result = await searchContent({
        rootId,
        query,
        scopePath: basePath === '' ? undefined : basePath,
        regex: false,
        caseSensitive: false,
        limit: SEARCH_LIMIT,
      })
      const hits: WikiSearchHit[] = []
      for (const match of result.matches) {
        if (!MARKDOWN_FILE.test(match.path)) continue
        const path = toWikiPath(basePath, match.path)
        if (path === null) continue
        hits.push({ path, line: match.line, preview: match.preview })
        if (hits.length === MAX_HITS) break
      }
      return hits
    },
    docLocation: (wikiPath) => ({ rootId, path: toExplorerPath(basePath, wikiPath) }),
    subscribe: (onChange) =>
      subscribeExplorerWatch(rootId, (signal) => {
        if (signal.kind === 'resync') onChange()
        else if (signal.events.some((event) => inside(event.path) || inside(event.oldPath))) onChange()
      }),
  }
  sources.set(key, source)
  return source
}
