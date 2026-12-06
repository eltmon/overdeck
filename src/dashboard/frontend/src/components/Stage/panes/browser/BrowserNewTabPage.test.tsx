import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserNewTabPage, engineLine } from './BrowserNewTabPage'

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

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const body = input.startsWith('/api/workspaces/')
        ? { services: [{ name: 'web', url: 'http://localhost:5173' }] }
        : input.startsWith('/api/browser/history')
          ? { entries: Array.from({ length: 6 }, (_, index) => entry(index)), nextCursor: null }
          : input === '/api/browser/status'
            ? STATUS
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
})
