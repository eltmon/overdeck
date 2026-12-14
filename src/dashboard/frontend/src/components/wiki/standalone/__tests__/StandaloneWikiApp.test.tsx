import type { WikiIndexResult } from '@overdeck/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WikiViewProps } from '../../WikiView'

const transport = vi.hoisted(() => ({
  getTransport: vi.fn(() => {
    throw new Error('no transport in the standalone viewer')
  }),
}))
vi.mock('../../../../lib/wsTransport', () => ({ getTransport: transport.getTransport }))

// Only the cases that say so replace WikiView with a stub that calls one handler.
const stub = vi.hoisted(() => ({ action: null as null | ((props: WikiViewProps) => void) }))
vi.mock('../../WikiView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../WikiView')>()
  return {
    ...actual,
    WikiView: (props: WikiViewProps) => {
      const action = stub.action
      if (!action) return <actual.WikiView {...props} />
      return (
        <button type="button" onClick={() => action(props)}>
          stub
        </button>
      )
    },
  }
})

import { StandaloneWikiApp } from '../StandaloneWikiApp'
import { clearViewerLinkCache } from '../viewerDocHost'
import { resetViewerLocationForTests } from '../viewerLocation'

const INDEX: WikiIndexResult = {
  kind: 'okf',
  home: 'index.md',
  pages: [
    { path: 'wiki/a.md', title: 'Alpha', frontMatter: { tags: [], sources: [] } },
    { path: 'wiki/b.md', title: 'Beta', frontMatter: { tags: [], sources: [] } },
  ],
  links: [{ from: 'index.md', to: 'wiki/b.md', line: 3 }],
  toc: null,
}

const PAGES: Record<string, string> = {
  'index.md': [
    '# Home',
    '',
    'Read [Beta](wiki/b.md) next.',
    '',
    '![Local diagram](assets/pic.png)',
    '',
    '![Remote badge](https://example.com/x.png)',
    '',
  ].join('\n'),
  'wiki/b.md': '# Beta\n\nThe second page.\n\n## Usage\n\nHow to use it.\n',
}

const fetchedUrls: string[] = []
let infoFails = false

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function fakeFetch(input: string): Promise<Response> {
  fetchedUrls.push(input)
  const url = new URL(input, 'http://127.0.0.1:4650')
  if (url.pathname === '/api/info') {
    if (infoFails) throw new Error('connection refused')
    return jsonResponse({ label: 'knowledge', kind: 'okf' })
  }
  if (url.pathname === '/api/index') return jsonResponse(INDEX)
  if (url.pathname === '/api/page') {
    const text = PAGES[url.searchParams.get('path') ?? '']
    return text === undefined ? jsonResponse({ error: 'Not found' }, 404) : new Response(text, { status: 200 })
  }
  if (url.pathname === '/api/stat') {
    const path = url.searchParams.get('path') ?? ''
    return jsonResponse({ kind: path in PAGES || path.startsWith('assets/') ? 'file' : 'missing' })
  }
  return jsonResponse({ error: 'Not found' }, 404)
}

function renderApp() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <StandaloneWikiApp />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  resetViewerLocationForTests()
  history.replaceState(null, '', '/')
  clearViewerLinkCache()
  infoFails = false
  stub.action = null
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

afterAll(() => {
  resetViewerLocationForTests()
  history.replaceState(null, '', '/')
})

describe('StandaloneWikiApp', () => {
  it('shows the home page and sets the document title', async () => {
    renderApp()
    expect(await screen.findByTestId('standalone-wiki')).toBeInTheDocument()
    await waitFor(() => expect(document.title).toBe('Index — knowledge'))
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument()
  })

  it('renders a relative link as a live link and a click changes the URL to /p/<path>', async () => {
    renderApp()
    fireEvent.click(await screen.findByRole('link', { name: 'Beta' }))
    expect(window.location.pathname).toBe('/p/wiki/b.md')
    expect(await screen.findByText('The second page.')).toBeInTheDocument()
    await waitFor(() => expect(document.title).toBe('Beta — knowledge'))
  })

  it('a local image loads from /api/asset and a remote image has no src', async () => {
    renderApp()
    expect(await screen.findByRole('img', { name: 'Local diagram' })).toHaveAttribute('src', '/api/asset?path=assets%2Fpic.png')
    expect(screen.getByRole('img', { name: 'Remote badge' })).not.toHaveAttribute('src')
  })

  it('never touches the WebSocket transport and only fetches /api/ URLs', async () => {
    fetchedUrls.length = 0
    transport.getTransport.mockClear()
    renderApp()
    expect(await screen.findByRole('img', { name: 'Local diagram' })).toBeInTheDocument()
    await screen.findByRole('link', { name: 'Beta' })
    expect(fetchedUrls.length).toBeGreaterThan(0)
    expect(transport.getTransport).not.toHaveBeenCalled()
    expect(fetchedUrls.filter((url) => !url.startsWith('/api/'))).toEqual([])
  })

  it('opens a non-page file in a new tab', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    stub.action = (props) => props.onOpenFile?.('assets/report.pdf')
    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'stub' }))
    expect(open).toHaveBeenCalledWith('/api/asset?path=assets%2Freport.pdf', '_blank', 'noopener')
  })

  it('a raw Markdown source navigates in place', async () => {
    stub.action = (props) => props.onOpenSource?.('raw/notes.md')
    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'stub' }))
    expect(window.location.pathname).toBe('/p/raw/notes.md')
  })

  it('shows an error when the server cannot be reached', async () => {
    infoFails = true
    renderApp()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach the viewer server: connection refused")
  })

  it('a ?c= concept address opens the page and scrolls to its heading', async () => {
    const hadScrollIntoView = typeof Element.prototype.scrollIntoView === 'function'
    if (!hadScrollIntoView) Element.prototype.scrollIntoView = function () {}
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView')
    history.replaceState(null, '', '/?c=wiki/b#usage')
    renderApp()
    expect(await screen.findByText('How to use it.')).toBeInTheDocument()
    expect(window.location.pathname).toBe('/p/wiki/b.md')
    const heading = screen.getByRole('heading', { name: 'Usage' })
    expect(heading).toHaveAttribute('data-heading-slug', 'usage')
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }))
    spy.mockRestore()
    if (!hadScrollIntoView) delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })
})
