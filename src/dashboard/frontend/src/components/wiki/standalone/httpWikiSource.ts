// The standalone wiki viewer's WikiSource (PAN-6403 D5, D8). It reads the
// index, pages and search results from the viewer server over plain HTTP, and
// gives every page a location so links, images and diagrams work. There is no
// file watcher: a window focus counts as a change, so the page refetches.

import type { WikiIndexResult } from '@overdeck/contracts'

import type { WikiSearchHit, WikiSource } from '../wikiSource'
import { VIEWER_ROOT_ID, clearViewerLinkCache } from './viewerDocHost'

async function request(url: string): Promise<Response> {
  const response = await fetch(url)
  if (response.ok) return response
  const fallback = `Request failed (${response.status})`
  let message = fallback
  try {
    const body = (await response.json()) as { error?: unknown }
    if (typeof body.error === 'string') message = body.error
  } catch {
    message = fallback
  }
  throw new Error(message)
}

export const httpWikiSource: WikiSource = {
  key: 'viewer',
  async index() {
    return (await (await request('/api/index')).json()) as WikiIndexResult
  },
  async readPage(wikiPath) {
    return (await request(`/api/page?path=${encodeURIComponent(wikiPath)}`)).text()
  },
  async search(query) {
    const trimmed = query.trim()
    if (!trimmed) return []
    const body = (await (await request(`/api/search?q=${encodeURIComponent(trimmed)}`)).json()) as { hits: WikiSearchHit[] }
    return body.hits
  },
  docLocation: (wikiPath) => ({ rootId: VIEWER_ROOT_ID, path: wikiPath }),
  subscribe(onChange) {
    const listener = () => {
      clearViewerLinkCache()
      onChange()
    }
    window.addEventListener('focus', listener)
    return () => window.removeEventListener('focus', listener)
  },
}

export async function fetchViewerInfo(): Promise<{ label: string; kind: 'karpathy' | 'okf' }> {
  return (await (await request('/api/info')).json()) as { label: string; kind: 'karpathy' | 'okf' }
}
