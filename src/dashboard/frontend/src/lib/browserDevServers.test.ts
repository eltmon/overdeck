import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { BrowserTabSnapshot } from '@overdeck/contracts'

import {
  loadBrowserDevServerListing,
  loadIssuesDevServers,
  openDevServer,
  stopBrowserDevServer,
  useBrowserDevServers,
  type BrowserDevServer,
} from './browserDevServers'

vi.mock('./wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-csrf': 't' })),
}))

const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => body }) as unknown as Response

let fetchMock: ReturnType<typeof vi.fn>
let client: QueryClient

/** Answers each route with its body; anything else is a 404. */
const routes = (bodies: Record<string, unknown>) =>
  fetchMock.mockImplementation(async (url: string) => {
    const key = Object.keys(bodies).find((prefix) => url.startsWith(prefix))
    return key === undefined ? json({}, false) : json(bodies[key])
  })

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)

const discovered = (port: number, over: Partial<BrowserDevServer> = {}): BrowserDevServer => ({
  label: 'vite',
  url: `http://localhost:${port}/`,
  port,
  status: 'running',
  source: 'discovered',
  owner: { kind: 'issue', issueId: 'PAN-1' },
  machine: null,
  pid: 200,
  stoppable: true,
  ...over,
})

const LIST = '/api/browser/dev-servers?'

describe('useBrowserDevServers', () => {
  it("merges discovered rows with an issue workspace's services, dropping a service on a discovered port", async () => {
    routes({
      [LIST]: { servers: [discovered(5173)], discovery: 'on', unreachable: [] },
      '/api/workspaces/PAN-1': {
        frontendUrl: 'https://feature-pan-1.example.localhost',
        services: [
          { name: 'web', url: 'http://localhost:5173' },
          { name: 'storybook', url: 'http://localhost:6006/' },
          { name: 'docs' },
        ],
      },
    })
    const { result } = renderHook(() => useBrowserDevServers({ kind: 'issue', issueId: 'PAN-1' }), { wrapper })
    await waitFor(() => expect(result.current.servers).toHaveLength(2))
    expect(result.current.servers.map(({ label, port, source, status }) => ({ label, port, source, status }))).toEqual([
      { label: 'vite', port: 5173, source: 'discovered', status: 'running' },
      { label: 'storybook', port: 6006, source: 'workspace', status: 'running' },
    ])
    expect(fetchMock).toHaveBeenCalledWith('/api/browser/dev-servers?issue=PAN-1', { credentials: 'include' })
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/PAN-1', { credentials: 'include' })
  })

  it("lists a conversation's servers from port discovery", async () => {
    routes({ [LIST]: { servers: [discovered(5173, { owner: { kind: 'conversation', name: 'my conv' } })], discovery: 'on', unreachable: [] } })
    const { result } = renderHook(() => useBrowserDevServers({ kind: 'conversation', name: 'my conv' }), { wrapper })
    await waitFor(() => expect(result.current.servers).toHaveLength(1))
    expect(fetchMock).toHaveBeenCalledWith('/api/browser/dev-servers?conversation=my%20conv', { credentials: 'include' })
  })

  it('returns no servers for a floating owner and makes no request', async () => {
    const { result } = renderHook(() => useBrowserDevServers({ kind: 'floating', group: 'pane-1' }), { wrapper })
    expect(result.current).toMatchObject({ servers: [], loading: false, discovery: 'on', unreachable: [] })
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('passes discovery off with its message through', async () => {
    routes({ [LIST]: { servers: [], discovery: 'off', message: 'off', unreachable: [] } })
    const { result } = renderHook(() => useBrowserDevServers({ kind: 'conversation', name: 'c' }), { wrapper })
    await waitFor(() => expect(result.current.discovery).toBe('off'))
    expect(result.current.message).toBe('off')
  })
})

describe('loadBrowserDevServerListing', () => {
  it('falls back to the Frontend and API URLs, with the default port as null', async () => {
    routes({
      '/api/workspaces/PAN-2': { frontendUrl: 'https://feature-pan-2.example.localhost', apiUrl: 'http://localhost:3011', services: [] },
    })
    expect((await loadBrowserDevServerListing({ kind: 'issue', issueId: 'PAN-2' })).servers.map(({ label, url, port }) => ({ label, url, port }))).toEqual([
      { label: 'Frontend', url: 'https://feature-pan-2.example.localhost/', port: null },
      { label: 'API', url: 'http://localhost:3011/', port: 3011 },
    ])
  })

  it("marks a Docker workspace's service rows stopped when its stack is unhealthy or never provisioned", async () => {
    for (const stackHealth of [{ healthy: false }, { healthy: true, stackExpected: false }]) {
      routes({ '/api/workspaces/PAN-4': { hasDocker: true, stackHealth, services: [{ name: 'web', url: 'http://localhost:5173' }] } })
      expect((await loadBrowserDevServerListing({ kind: 'issue', issueId: 'PAN-4' })).servers.map((row) => row.status)).toEqual(['stopped'])
    }
    routes({ '/api/workspaces/PAN-4': { hasDocker: true, stackHealth: { healthy: true }, services: [{ name: 'web', url: 'http://localhost:5173' }] } })
    expect((await loadBrowserDevServerListing({ kind: 'issue', issueId: 'PAN-4' })).servers.map((row) => row.status)).toEqual(['running'])
  })

  it('yields no servers for a failed request or a non-http URL', async () => {
    fetchMock.mockResolvedValue(json({ error: 'nope' }, false))
    expect((await loadBrowserDevServerListing({ kind: 'issue', issueId: 'PAN-3' })).servers).toEqual([])
    routes({ '/api/workspaces/PAN-3': { services: [{ name: 'x', url: 'javascript:alert(1)' }] } })
    expect((await loadBrowserDevServerListing({ kind: 'issue', issueId: 'PAN-3' })).servers).toEqual([])
    fetchMock.mockRejectedValue(new Error('offline'))
    expect(await loadBrowserDevServerListing({ kind: 'conversation', name: 'c' })).toEqual({ servers: [], discovery: 'on', unreachable: [] })
  })
})

describe('loadIssuesDevServers (PAN-7369)', () => {
  it('asks for all issues in one request and reads no workspace', async () => {
    const servers = [discovered(5173), discovered(5174, { owner: { kind: 'issue', issueId: 'PAN-2' } })]
    routes({ [LIST]: { servers, discovery: 'on', unreachable: [] } })
    expect(await loadIssuesDevServers(['PAN-1', 'PAN-2'])).toEqual(servers)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/browser/dev-servers?issues=PAN-1,PAN-2'])
  })

  it('asks for nothing without issues, and yields none for a refused request', async () => {
    expect(await loadIssuesDevServers([])).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockResolvedValue(json({ error: 'nope' }, false))
    expect(await loadIssuesDevServers(['PAN-1'])).toEqual([])
  })
})

describe('openDevServer (D-24)', () => {
  const localTab = { tabId: 'tab-1', executionHost: { kind: 'local' } } as unknown as BrowserTabSnapshot
  const target = () => ({
    owner: { kind: 'issue', issueId: 'PAN-1' } as const,
    snapshot: localTab,
    navigate: vi.fn(),
    activateTab: vi.fn(),
  })

  it('opens a linked row from a local tab in a new tab on that machine', async () => {
    const open = vi.fn(async () => ({ tabId: 'tab-2' }) as BrowserTabSnapshot)
    const shown = target()
    await openDevServer(discovered(3000, { machine: { environmentId: 'env-fly', label: 'fly-box' } }), shown, open)
    expect(open).toHaveBeenCalledWith({
      owner: { kind: 'issue', issueId: 'PAN-1' },
      url: 'http://localhost:3000/',
      executionHost: { kind: 'linked', environmentId: 'env-fly', label: 'fly-box' },
    })
    expect(shown.activateTab).toHaveBeenCalledWith('tab-2')
    expect(shown.navigate).not.toHaveBeenCalled()
  })

  it('navigates the local tab to a local row, preferring its label URL', async () => {
    const open = vi.fn()
    const shown = target()
    await openDevServer(discovered(5173), shown, open)
    expect(shown.navigate).toHaveBeenCalledWith('http://localhost:5173/')
    await openDevServer(discovered(5174, { labelUrl: 'http://web.pan-1.preview.localhost:41234/' }), shown, open)
    expect(shown.navigate).toHaveBeenLastCalledWith('http://web.pan-1.preview.localhost:41234/')
    expect(open).not.toHaveBeenCalled()
  })
})

describe('stopBrowserDevServer', () => {
  it('posts the pid and port, and returns a refusal message', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) } as unknown as Response)
    expect(await stopBrowserDevServer(discovered(5173))).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith('/api/browser/dev-servers/stop', expect.objectContaining({ method: 'POST', body: JSON.stringify({ pid: 200, port: 5173 }) }))
    fetchMock.mockResolvedValueOnce(json({ error: 'shared-group', message: 'Stop it from its terminal.' }, false))
    expect(await stopBrowserDevServer(discovered(5173))).toEqual({ ok: false, message: 'Stop it from its terminal.' })
  })
})
