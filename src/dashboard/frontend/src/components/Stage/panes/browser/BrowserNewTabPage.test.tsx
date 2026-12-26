import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { issuesDevServersQueryKey } from '../../../../lib/browserDevServers'
import { useCookieImportWizard } from '../../../../lib/cookieImportWizardStore'
import { DialogProvider } from '../../../DialogProvider'
import { BrowserNewTabPage, DISCOVERY_OFF_LINE, engineLine } from './BrowserNewTabPage'

// PAN-6039 (WI-20, FR-4): the new-tab page.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))

const entry = (index: number) => ({
  entryId: `e-${index}`,
  url: `https://site-${index}.test/`,
  title: `Site ${index}`,
  projectKey: null,
  profileId: 'default',
  visitCount: 1,
  lastVisitedAt: '2026-12-05T00:00:00.000Z',
  favicon: null,
})

const STATUS = {
  serverEpoch: 'e',
  engine: { ok: true, provider: 'bundled', executablePath: '/x', version: '153.0.8010.12', running: true, sandbox: true },
  warnings: [],
  tabs: { total: 1, live: 1, maxTabs: 32 },
  memorySaver: { enabled: true, idleHours: 4 },
}

// PAN-6045: what GET /api/browser/cookie-import/sources answers ({} hides the import hint).
let sourcesBody: unknown = {}
// PAN-6047: what GET /api/browser/dev-servers answers, and the stop route's answer.
let devServersBody: unknown = {}
let stopAnswer: { status: number; body: unknown } = { status: 204, body: null }

beforeEach(() => {
  sourcesBody = {}
  devServersBody = {}
  stopAnswer = { status: 204, body: null }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      if (input === '/api/browser/dev-servers/stop') {
        return stopAnswer.status === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(stopAnswer.body), { status: stopAnswer.status })
      }
      const body = input.startsWith('/api/browser/dev-servers?')
        ? devServersBody
        : input.startsWith('/api/workspaces/')
        ? { services: [{ name: 'web', url: 'http://localhost:5173' }] }
        : input.startsWith('/api/browser/history')
          ? { entries: Array.from({ length: 6 }, (_, index) => entry(index)), nextCursor: null }
          : input === '/api/browser/status'
            ? STATUS
            : input.startsWith('/api/browser/cookie-import/sources')
              ? sourcesBody
              : {}
      return new Response(JSON.stringify(body), { status: 200 })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('BrowserNewTabPage', () => {
  it("lists the workspace's dev servers, opening one in the tab", async () => {
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ navStatus: { _tag: 'Idle' } }) })
    renderWithBrowserChrome(<BrowserNewTabPage />, chrome, client())
    expect(screen.getByText('This workspace')).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: /web/ }))
    expect(screen.getByText(':5173')).toBeTruthy()
    expect(chrome.actions.navigate).toHaveBeenCalledWith('http://localhost:5173/')
  })

  it('lists six recent pages', async () => {
    renderWithBrowserChrome(<BrowserNewTabPage />, fakeBrowserChrome(), client())
    expect(screen.getByText('Recent pages')).toBeTruthy()
    for (let index = 0; index < 6; index++) expect(await screen.findByText(`Site ${index}`)).toBeTruthy()
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain('/api/browser/history?order=recent&limit=6')
  })

  it('says the engine is ready with its major version', async () => {
    renderWithBrowserChrome(<BrowserNewTabPage />, fakeBrowserChrome(), client())
    expect(await screen.findByText('Chromium 153 · ready')).toBeTruthy()
    expect(engineLine({ ...STATUS, engine: { ok: false, reason: 'engine_not_installed', message: 'Chromium is not installed.', fixCommand: null } } as never)).toBe(
      'The browser engine is not ready: Chromium is not installed.',
    )
  })

  // PAN-6045 (WI-21): the cookie-import hint.
  const sources = (overrides: Record<string, unknown> = {}) => ({
    machine: 'workstation',
    platform: 'linux',
    policy: { allowed: true, message: null, organization: null, supportUrl: null },
    lastImport: null,
    importedProfileIds: [],
    sources: [{ id: 'chrome', name: 'Chrome', engine: 'chromium', blocked: null, profiles: [{ directory: 'Default', name: 'Default', cookieCount: 4 }] }],
    ...overrides,
  })

  it('offers to import cookies from Chrome into this tab\'s profile', async () => {
    sourcesBody = sources()
    useCookieImportWizard.getState().close()
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ profileId: 'p-1' }) })
    renderWithBrowserChrome(<BrowserNewTabPage />, chrome, client())
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in faster: import cookies from Chrome' }))
    expect(useCookieImportWizard.getState()).toMatchObject({ isOpen: true, targetProfileId: 'p-1', opener: { owner: chrome.owner } })
    useCookieImportWizard.getState().close()
  })

  it('hides the hint for Incognito, when import is off, and after the profile had an import', async () => {
    for (const [body, profileId] of [
      [sources(), 'incognito'],
      [sources({ policy: { allowed: false, message: 'off', organization: null, supportUrl: null } }), 'default'],
      [sources({ importedProfileIds: ['default'] }), 'default'],
    ] as const) {
      sourcesBody = body
      vi.mocked(fetch).mockClear()
      const queryClient = client()
      const { unmount } = renderWithBrowserChrome(<BrowserNewTabPage />, fakeBrowserChrome({ snapshot: browserTestSnapshot({ profileId }) }), queryClient)
      expect(await screen.findByText('Chromium 153 · ready')).toBeTruthy()
      if (profileId !== 'incognito') {
        await vi.waitFor(() => expect(queryClient.getQueryData(['browser', 'cookie-import', 'sources'])).toBeDefined())
      }
      expect(screen.queryByText(/Sign in faster/)).toBeNull()
      unmount()
    }
  })
})

// PAN-6047 (WI-5): discovered rows, Stop, stopped and linked rows, discovery lines.
describe('BrowserNewTabPage dev servers (PAN-6047)', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    label: 'vite',
    url: 'http://localhost:5173/',
    port: 5173,
    status: 'running',
    source: 'discovered',
    owner: { kind: 'issue', issueId: 'PAN-1' },
    machine: null,
    pid: 4242,
    processName: 'node',
    stoppable: true,
    ...over,
  })
  const list = (servers: unknown[], extra: Record<string, unknown> = {}) => ({ servers, discovery: 'on', unreachable: [], ...extra })
  const render = (queryClient = client()) =>
    renderWithBrowserChrome(
      <DialogProvider>
        <BrowserNewTabPage />
      </DialogProvider>,
      fakeBrowserChrome({ snapshot: browserTestSnapshot({ navStatus: { _tag: 'Idle' } }) }),
      queryClient,
    )

  it('asks before Stop and then posts to the stop route', async () => {
    devServersBody = list([row()])
    render()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Stop vite (:5173)? This ends its process group.')
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).not.toContain('/api/browser/dev-servers/stop')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop' }))
    await vi.waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/browser/dev-servers/stop', expect.objectContaining({ method: 'POST', body: JSON.stringify({ pid: 4242, port: 5173 }) })),
    )
  })

  it("refreshes Home's browser card after a stop (PAN-7369)", async () => {
    devServersBody = list([row()])
    const queryClient = client()
    const card = issuesDevServersQueryKey(['PAN-1'])
    queryClient.setQueryData(card, [])
    render(queryClient)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop' }))
    await vi.waitFor(() => expect(queryClient.getQueryState(card)?.isInvalidated).toBe(true))
  })

  it("shows a refused stop's message under the row", async () => {
    devServersBody = list([row()])
    stopAnswer = { status: 409, body: { error: 'shared-group', message: 'This server shares its process group with Overdeck.' } }
    render()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop' }))
    expect((await screen.findByRole('alert')).textContent).toBe('This server shares its process group with Overdeck.')
  })

  it('mutes a stopped row without a Stop button and prefixes a linked row with its machine', async () => {
    devServersBody = list([
      row({ label: 'api', port: 8090, url: 'http://localhost:8090/', status: 'stopped', source: 'configured', pid: null, stoppable: false }),
      row({ label: 'web', port: 3000, url: 'http://localhost:3000/', machine: { environmentId: 'env-fly', label: 'fly-box' }, stoppable: false }),
    ])
    const { container } = render()
    expect(await screen.findByText('stopped')).toBeTruthy()
    expect(screen.getByText('running on fly-box')).toBeTruthy()
    expect(container.querySelector('[data-dev-server-status="running"]')?.textContent).toContain('fly-box web')
    expect(container.querySelector('[data-dev-server-status="stopped"]')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  })

  it('says when discovery is off', async () => {
    devServersBody = list([], { discovery: 'off', message: 'off' })
    render()
    expect(await screen.findByText('Dev-server discovery is off (Settings → Browser → Network).')).toBeTruthy()
    expect(DISCOVERY_OFF_LINE).toBe('Dev-server discovery is off (Settings → Browser → Network).')
  })

  it('names a machine that did not answer', async () => {
    devServersBody = list([], { unreachable: [{ environmentId: 'env-lap', label: 'laptop' }] })
    render()
    expect(await screen.findByText('laptop did not answer.')).toBeTruthy()
  })
})
