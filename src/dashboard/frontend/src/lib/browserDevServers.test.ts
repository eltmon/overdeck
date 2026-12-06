import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import { loadBrowserDevServers, useBrowserDevServers } from './browserDevServers'

const json = (body: unknown, ok = true) => ({ ok, json: async () => body }) as unknown as Response

let fetchMock: ReturnType<typeof vi.fn>
let client: QueryClient

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)

describe('useBrowserDevServers', () => {
  it("returns an issue workspace's services that have URLs", async () => {
    fetchMock.mockResolvedValue(
      json({
        frontendUrl: 'https://feature-pan-1.example.localhost',
        services: [
          { name: 'web', url: 'http://localhost:5173' },
          { name: 'storybook', url: 'http://localhost:6006/' },
          { name: 'docs' },
        ],
      }),
    )
    const { result } = renderHook(() => useBrowserDevServers({ kind: 'issue', issueId: 'PAN-1' }), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.servers).toEqual([
      { label: 'web', url: 'http://localhost:5173/', port: 5173 },
      { label: 'storybook', url: 'http://localhost:6006/', port: 6006 },
    ])
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/PAN-1', { credentials: 'include' })
  })

  it("returns a conversation's preview ports on localhost", async () => {
    fetchMock.mockResolvedValue(json({ ports: [{ port: 5173, label: 'web' }] }))
    const { result } = renderHook(() => useBrowserDevServers({ kind: 'conversation', name: 'my conv' }), { wrapper })
    await waitFor(() => expect(result.current.servers).toHaveLength(1))
    expect(result.current.servers[0]).toEqual({ label: 'web', url: 'http://localhost:5173', port: 5173 })
    expect(fetchMock).toHaveBeenCalledWith('/api/conversations/my%20conv/preview-ports', { credentials: 'include' })
  })

  it('returns no servers for a floating owner and makes no request', async () => {
    const { result } = renderHook(() => useBrowserDevServers({ kind: 'floating', group: 'pane-1' }), { wrapper })
    expect(result.current).toEqual({ servers: [], loading: false })
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('loadBrowserDevServers', () => {
  it('falls back to the Frontend and API URLs, with the default port as null', async () => {
    fetchMock.mockResolvedValue(
      json({ frontendUrl: 'https://feature-pan-2.example.localhost', apiUrl: 'http://localhost:3011', services: [] }),
    )
    expect(await loadBrowserDevServers({ kind: 'issue', issueId: 'PAN-2' })).toEqual([
      { label: 'Frontend', url: 'https://feature-pan-2.example.localhost/', port: null },
      { label: 'API', url: 'http://localhost:3011/', port: 3011 },
    ])
  })

  it('yields no servers for a failed request or a non-http URL', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'nope' }, false))
    expect(await loadBrowserDevServers({ kind: 'issue', issueId: 'PAN-3' })).toEqual([])
    fetchMock.mockResolvedValueOnce(json({ services: [{ name: 'x', url: 'javascript:alert(1)' }] }))
    expect(await loadBrowserDevServers({ kind: 'issue', issueId: 'PAN-3' })).toEqual([])
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    expect(await loadBrowserDevServers({ kind: 'conversation', name: 'c' })).toEqual([])
  })
})
