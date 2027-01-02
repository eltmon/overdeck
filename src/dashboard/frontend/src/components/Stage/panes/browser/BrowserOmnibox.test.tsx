import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserOmnibox } from './BrowserOmnibox'

// PAN-6039 (WI-21, FR-2): the omnibox.
const explorer = vi.hoisted(() => ({
  listDir: vi.fn(async () => ({ entries: [], truncated: false, absPath: '/w/feature-pan-1' })),
  searchFiles: vi.fn(async () => ({ paths: [] as string[] })),
}))
vi.mock('../../../explorer/explorer-rpc', () => explorer)

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))

const entry = (url: string, title: string, id: string) => ({
  entryId: id,
  url,
  title,
  projectKey: null,
  profileId: 'default',
  visitCount: 2,
  lastVisitedAt: '2026-12-05T00:00:00.000Z',
  favicon: null,
})

let calls: Array<{ readonly url: string; readonly method: string; readonly body?: string }>
let devServersBody: unknown = {}

beforeEach(() => {
  calls = []
  devServersBody = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', ...(typeof init.body === 'string' ? { body: init.body } : {}) })
      if (url.startsWith('/api/browser/dev-servers?')) return new Response(JSON.stringify(devServersBody))
      if (url === '/api/browser/tabs' && init.method === 'POST') return new Response(JSON.stringify(browserTestSnapshot({ tabId: 'tab-linked' })))
      if (url.startsWith('/api/browser/history?')) {
        return new Response(JSON.stringify({ entries: [entry('http://127.0.0.1:4000/', 'Local app', 'h-1')], nextCursor: null }))
      }
      if (url.startsWith('/api/browser/history/')) return new Response(JSON.stringify({ entry: entry('http://127.0.0.1:4000/', 'Local app', 'h-1') }))
      return new Response(JSON.stringify({}))
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

const type = (text: string) => {
  const input = screen.getByRole('combobox', { name: 'Address' })
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: text } })
  return input
}

describe('BrowserOmnibox', () => {
  it('lists switch-to-tab before history and the search row last', async () => {
    const other = browserTestSnapshot({ tabId: 'tab-2', navStatus: { _tag: 'Success', url: 'http://localhost:3000/', title: 'Docs' } })
    renderWithBrowserChrome(<BrowserOmnibox />, fakeBrowserChrome({ ownerTabs: [browserTestSnapshot(), other] }), client())
    type('loc')
    await screen.findByText('Local app')
    const options = screen.getAllByRole('option')
    expect(options.length).toBeLessThanOrEqual(8)
    const texts = options.map((option) => option.textContent ?? '')
    expect(texts.findIndex((text) => text.startsWith('Switch to tab'))).toBeLessThan(texts.findIndex((text) => text.includes('127.0.0.1:4000')))
    expect(texts.at(-1)).toContain('Search DuckDuckGo for “loc”')
    expect(calls.some((call) => call.url === '/api/browser/history?q=loc&order=frequent&limit=6')).toBe(true)
  })

  it('the list owns the options, each beside its remove button (PAN-8429)', async () => {
    renderWithBrowserChrome(<BrowserOmnibox />, fakeBrowserChrome(), client())
    type('local')
    await screen.findByText('Local app')
    const list = screen.getByRole('listbox', { name: 'Suggestions' })
    const options = screen.getAllByRole('option')
    expect(list.getAttribute('aria-owns')!.split(' ')).toEqual(options.map((option) => option.id))
    expect(list.childElementCount).toBe(0)
    for (const option of options) expect(option.querySelector('button')).toBeNull()
    const remove = screen.getByRole('button', { name: 'Remove http://127.0.0.1:4000/ from history' })
    expect(options.map((option) => option.parentElement)).toContain(remove.parentElement)
  })

  it('searches the configured engine for text that is not a URL', () => {
    const chrome = fakeBrowserChrome({
      settings: {
        searchEngine: 'kagi',
        customSearchUrl: '',
        openLinksIn: 'overdeck',
        homePage: null,
        defaultZoom: 100,
        defaultAppearance: 'system',
        defaultViewport: { _tag: 'Fill' },
        downloadsDir: '/d',
        keepSessionCookies: true,
        offerToSavePasswords: true,
        passwordFillReauth: false,
      },
    })
    renderWithBrowserChrome(<BrowserOmnibox />, chrome, client())
    const input = type('two words')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(chrome.actions.navigate).toHaveBeenCalledWith('two words')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('opens the search row with the engine URL', () => {
    const chrome = fakeBrowserChrome({
      settings: {
        searchEngine: 'kagi',
        customSearchUrl: '',
        openLinksIn: 'overdeck',
        homePage: null,
        defaultZoom: 100,
        defaultAppearance: 'system',
        defaultViewport: { _tag: 'Fill' },
        downloadsDir: '/d',
        keepSessionCookies: true,
        offerToSavePasswords: true,
        passwordFillReauth: false,
      },
    })
    renderWithBrowserChrome(<BrowserOmnibox />, chrome, client())
    type('two words')
    fireEvent.click(screen.getByText('Search Kagi for “two words”'))
    expect(chrome.actions.navigate).toHaveBeenCalledWith('https://kagi.com/search?q=two%20words')
  })

  it('removes a history row', async () => {
    renderWithBrowserChrome(<BrowserOmnibox />, fakeBrowserChrome(), client())
    type('local')
    await screen.findByText('Local app')
    fireEvent.click(screen.getByRole('button', { name: 'Remove http://127.0.0.1:4000/ from history' }))
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/browser/history/h-1', method: 'DELETE' }))
    expect(screen.queryByText('Local app')).toBeNull()
  })

  it('is disabled unless this viewer controls the tab', () => {
    renderWithBrowserChrome(<BrowserOmnibox />, fakeBrowserChrome({ canOperate: false }), client())
    expect((screen.getByRole('combobox', { name: 'Address' }) as HTMLInputElement).disabled).toBe(true)
  })
})

// PAN-6047 (WI-6, D-24): a linked server suggestion opens on its machine.
describe('BrowserOmnibox dev servers (PAN-6047)', () => {
  it('opens a linked server from a local tab in a new tab on that machine', async () => {
    devServersBody = {
      servers: [
        {
          label: 'docs',
          url: 'http://localhost:3000/',
          port: 3000,
          status: 'running',
          source: 'discovered',
          owner: { kind: 'issue', issueId: 'PAN-1' },
          machine: { environmentId: 'env-lap', label: 'laptop' },
          pid: 7,
          stoppable: true,
        },
      ],
      discovery: 'on',
      unreachable: [],
    }
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserOmnibox />, chrome, client())
    type('docs')
    fireEvent.click(await screen.findByText('Dev server · laptop · :3000'))
    await waitFor(() => expect(chrome.actions.activateTab).toHaveBeenCalledWith('tab-linked'))
    const opened = calls.find((call) => call.url === '/api/browser/tabs' && call.method === 'POST')
    expect(JSON.parse(opened?.body ?? '{}')).toMatchObject({
      url: 'http://localhost:3000/',
      executionHost: { kind: 'linked', environmentId: 'env-lap', label: 'laptop' },
    })
    expect(chrome.actions.navigate).not.toHaveBeenCalled()
  })
})

describe('BrowserOmnibox documents (PAN-6052)', () => {
  it("shows a document page's file address and navigates a document row with its address", async () => {
    explorer.searchFiles.mockResolvedValueOnce({ paths: ['site/index.html', 'src/a.ts'] })
    const document = { address: 'file:///w/feature-pan-1/site/index.html', name: 'index.html', shareable: true }
    const chrome = fakeBrowserChrome({ documentPage: document })
    renderWithBrowserChrome(<BrowserOmnibox />, chrome, client())
    expect(screen.getByRole('combobox', { name: 'Address' })).toHaveValue('file:///w/feature-pan-1/site/index.html')
    type('index')
    const row = await screen.findByText('site/index.html')
    expect(explorer.searchFiles).toHaveBeenCalledWith('issue:PAN-1', 'index', 50)
    fireEvent.click(row)
    expect(chrome.actions.navigate).toHaveBeenCalledWith('file:///w/feature-pan-1/site/index.html')
  })
})
