// Wiki model (PAN-6388, WI-4a): pure functions over a wiki index and its
// paths. No React, no stores, no RPCs, so the view and its tests share them.
//
// A wiki is addressed by an explorer root and its folder inside that root
// (`basePath`, '' = the root itself). Wiki paths are relative to that folder;
// explorer paths are relative to the root. Both use POSIX separators.

import type { WikiIndexResult, WikiPage, WikiRef } from '@overdeck/contracts'

export interface WikiPageLink {
  path: string
  title: string
}

const NAV_BEGIN = '<!-- NAV:BEGIN -->'
const NAV_END = '<!-- NAV:END -->'
const PAGE_SUFFIX = /\.(md|mdx|markdown)$/i

/** OKF concept ID of a wiki path: the path without its Markdown suffix ('capture/log.md' → 'capture/log'). */
export function conceptIdOf(wikiPath: string): string {
  return wikiPath.replace(PAGE_SUFFIX, '')
}

/** The wiki path of a concept ID: '.md' appended unless it already ends in a Markdown suffix; a leading '/' dropped. */
export function conceptPagePath(conceptId: string): string {
  const id = conceptId.replace(/^\/+/, '')
  return PAGE_SUFFIX.test(id) ? id : `${id}.md`
}

/** base + wiki path → explorer path. */
export function toExplorerPath(basePath: string, wikiPath: string): string {
  if (basePath === '') return wikiPath
  if (wikiPath === '') return basePath
  return `${basePath}/${wikiPath}`
}

/** explorer path → wiki path, or null when the path is not inside the wiki. */
export function toWikiPath(basePath: string, explorerPath: string): string | null {
  if (basePath === '') return explorerPath
  if (explorerPath === basePath) return ''
  return explorerPath.startsWith(`${basePath}/`) ? explorerPath.slice(basePath.length + 1) : null
}

/** The wiki whose folder contains `explorerPath` (the deepest one), among wikis of `rootId`. */
export function wikiContaining(wikis: readonly WikiRef[], rootId: string, explorerPath: string): WikiRef | null {
  let best: WikiRef | null = null
  for (const wiki of wikis) {
    if (wiki.rootId !== rootId || toWikiPath(wiki.basePath, explorerPath) === null) continue
    if (!best || wiki.basePath.length > best.basePath.length) best = wiki
  }
  return best
}

/** Pages in reading order: the reading path's entries; with no reading path, pages sorted by path. */
export function readingOrder(index: WikiIndexResult): WikiPageLink[] {
  if (index.toc) {
    return index.toc.parts.flatMap((part) => part.entries.map((entry) => ({ path: entry.path, title: entry.title })))
  }
  return [...index.pages]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((page) => ({ path: page.path, title: page.title }))
}

/** The neighbours of `path` in reading order; both undefined when the wiki has no reading path or the page is not listed. */
export function previousNext(index: WikiIndexResult, path: string): { previous?: WikiPageLink; next?: WikiPageLink } {
  if (!index.toc) return {}
  const order = readingOrder(index)
  const at = order.findIndex((entry) => entry.path === path)
  if (at < 0) return {}
  return {
    ...(at > 0 ? { previous: order[at - 1] } : {}),
    ...(at < order.length - 1 ? { next: order[at + 1] } : {}),
  }
}

/** Distinct pages that link to `path`, sorted by title; the home page and reading path file count as sources. */
export function backlinksOf(index: WikiIndexResult, path: string): WikiPageLink[] {
  const sources = new Set<string>()
  for (const link of index.links) {
    if (link.to === path && link.from !== path) sources.add(link.from)
  }
  return [...sources]
    .map((source) => ({ path: source, title: titleOf(index, source) }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path))
}

/** Folder segments and file name for the breadcrumb: 'wiki/cross/people.md' → ['wiki', 'cross', 'people.md']. */
export function breadcrumbOf(wikiPath: string): string[] {
  return wikiPath.split('/').filter((segment) => segment !== '')
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

function fileNameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? path : path.slice(slash + 1)
}

/** Pages grouped by their folder ('' first, then folders sorted), each group sorted by title. */
export function pagesByFolder(pages: readonly WikiPage[]): { folder: string; pages: WikiPage[] }[] {
  const groups = new Map<string, WikiPage[]>()
  for (const page of pages) {
    const folder = folderOf(page.path)
    const group = groups.get(folder)
    if (group) group.push(page)
    else groups.set(folder, [page])
  }
  return [...groups.keys()]
    .sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
    .map((folder) => ({
      folder,
      pages: [...(groups.get(folder) ?? [])].sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path)),
    }))
}

/** The title of a path: its page title, 'Index' for the home page, 'Reading path' for the reading path file, else the file name. */
export function titleOf(index: WikiIndexResult, path: string): string {
  const page = index.pages.find((p) => p.path === path)
  if (page) return page.title
  if (path === index.home) return 'Index'
  if (index.toc && path === index.toc.path) return 'Reading path'
  return fileNameOf(path)
}

/**
 * The text with the generated navigation footer removed: the last
 * NAV:BEGIN…NAV:END block and the blank lines before it, keeping what follows.
 * Markers inside fenced code are ignored. Same rule as stripNavBlock in
 * src/lib/wiki/format.ts.
 */
export function stripNavFooter(text: string): string {
  const lines = text.split('\n')
  let inFence = false
  let pendingBegin = -1
  let lastBegin = -1
  let lastEnd = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const trimmed = line.trim()
    if (trimmed === NAV_BEGIN) {
      pendingBegin = i
    } else if (trimmed === NAV_END && pendingBegin !== -1) {
      lastBegin = pendingBegin
      lastEnd = i
      pendingBegin = -1
    }
  }
  if (lastBegin === -1) return text
  let cutStart = lastBegin
  while (cutStart > 0 && lines[cutStart - 1].trim() === '') cutStart--
  const kept = [...lines.slice(0, cutStart), ...lines.slice(lastEnd + 1)].join('\n')
  return kept.replace(/\n*$/, '') + '\n'
}

/** True when the path is under the wiki's raw/ folder (a source, not a page). */
export function isRawSource(wikiPath: string): boolean {
  return wikiPath === 'raw' || wikiPath.startsWith('raw/')
}
