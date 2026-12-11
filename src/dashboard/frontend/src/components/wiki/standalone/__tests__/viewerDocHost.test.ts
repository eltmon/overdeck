import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearViewerLinkCache, viewerDocHost } from '../viewerDocHost'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  clearViewerLinkCache()
  fetchMock = vi.fn(async () => jsonResponse({ kind: 'file' }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearViewerLinkCache()
})

describe('viewerDocHost', () => {
  it('linkTarget asks /api/stat once per path', async () => {
    await expect(viewerDocHost.linkTarget('viewer:wiki', 'wiki/a b.md')).resolves.toBe('file')
    await expect(viewerDocHost.linkTarget('viewer:wiki', 'wiki/a b.md')).resolves.toBe('file')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/stat?path=wiki%2Fa%20b.md')
  })

  it('linkTarget answers missing for a failed request', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Missing path' }, 400))
    await expect(viewerDocHost.linkTarget('viewer:wiki', 'wiki/x.md')).resolves.toBe('missing')
  })

  it('linkTarget reports a folder and treats an unknown kind as missing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ kind: 'dir' }))
    await expect(viewerDocHost.linkTarget('viewer:wiki', 'wiki')).resolves.toBe('dir')
    fetchMock.mockResolvedValueOnce(jsonResponse({ kind: 'socket' }))
    await expect(viewerDocHost.linkTarget('viewer:wiki', 'odd')).resolves.toBe('missing')
  })

  it('clearViewerLinkCache asks again', async () => {
    await viewerDocHost.linkTarget('viewer:wiki', 'wiki/a.md')
    clearViewerLinkCache()
    await viewerDocHost.linkTarget('viewer:wiki', 'wiki/a.md')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('clearViewerLinkCache bumps the revision and notifies subscribers until they unsubscribe', () => {
    const onChange = vi.fn()
    const unsubscribe = viewerDocHost.subscribe!(onChange)
    const before = viewerDocHost.revision!()
    clearViewerLinkCache()
    expect(viewerDocHost.revision!()).toBe(before + 1)
    expect(onChange).toHaveBeenCalledTimes(1)
    unsubscribe()
    clearViewerLinkCache()
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('assetUrl encodes the path', () => {
    expect(viewerDocHost.assetUrl('viewer:wiki', 'assets/a b.png')).toBe('/api/asset?path=assets%2Fa%20b.png')
  })

  it('the host allows no external assets and resolves no file paths', () => {
    expect(viewerDocHost.externalAssets).toBe(false)
    expect(viewerDocHost.resolvesFilePaths).toBe(false)
  })
})
