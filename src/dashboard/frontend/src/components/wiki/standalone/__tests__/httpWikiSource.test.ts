import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchViewerInfo, httpWikiSource } from '../httpWikiSource'
import { clearViewerLinkCache, viewerDocHost } from '../viewerDocHost'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const INDEX = { kind: 'okf', home: 'index.md', pages: [], links: [], toc: null }

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  clearViewerLinkCache()
  fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/index') return jsonResponse(INDEX)
    if (url === '/api/info') return jsonResponse({ label: 'knowledge', kind: 'okf' })
    if (url.startsWith('/api/page?')) return new Response('# Page\n', { status: 200 })
    if (url.startsWith('/api/search?')) return jsonResponse({ hits: [{ path: 'wiki/a.md', line: 3, preview: 'gateway' }] })
    if (url.startsWith('/api/stat?')) return jsonResponse({ kind: 'file' })
    return jsonResponse({ error: 'Not found' }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearViewerLinkCache()
})

describe('httpWikiSource', () => {
  it('index fetches /api/index', async () => {
    await expect(httpWikiSource.index()).resolves.toEqual(INDEX)
    expect(fetchMock).toHaveBeenCalledWith('/api/index')
  })

  it('readPage encodes the path', async () => {
    await expect(httpWikiSource.readPage('wiki/a b#c.md')).resolves.toBe('# Page\n')
    expect(fetchMock).toHaveBeenCalledWith('/api/page?path=wiki%2Fa%20b%23c.md')
  })

  it("a failed request rejects with the server's error text", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'This file cannot be shown as a page.' }, 415))
    await expect(httpWikiSource.readPage('raw/blob.dat')).rejects.toThrow('This file cannot be shown as a page.')
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 500 }))
    await expect(httpWikiSource.readPage('wiki/a.md')).rejects.toThrow('Request failed (500)')
  })

  it('search with an empty query sends no request', async () => {
    await expect(httpWikiSource.search('   ')).resolves.toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('search returns the hits', async () => {
    await expect(httpWikiSource.search(' gate way ')).resolves.toEqual([{ path: 'wiki/a.md', line: 3, preview: 'gateway' }])
    expect(fetchMock).toHaveBeenCalledWith('/api/search?q=gate%20way')
  })

  it('docLocation uses the viewer root and the wiki path', () => {
    expect(httpWikiSource.docLocation('wiki/a.md')).toEqual({ rootId: 'viewer:wiki', path: 'wiki/a.md' })
    expect(httpWikiSource.docLocation('')).toEqual({ rootId: 'viewer:wiki', path: '' })
  })

  it('subscribe calls onChange on window focus and stops after unsubscribe', async () => {
    await viewerDocHost.linkTarget('viewer:wiki', 'wiki/a.md')
    const onChange = vi.fn()
    const unsubscribe = httpWikiSource.subscribe(onChange)
    window.dispatchEvent(new Event('focus'))
    expect(onChange).toHaveBeenCalledTimes(1)
    // The focus also cleared the link cache, so the next check asks the server again.
    await viewerDocHost.linkTarget('viewer:wiki', 'wiki/a.md')
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/stat?'))).toHaveLength(2)
    unsubscribe()
    window.dispatchEvent(new Event('focus'))
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('fetchViewerInfo reads /api/info', async () => {
    await expect(fetchViewerInfo()).resolves.toEqual({ label: 'knowledge', kind: 'okf' })
  })
})
