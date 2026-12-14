import type { WikiIndexResult, WikiPage } from '@overdeck/contracts'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WikiSource } from '../wikiSource'
import { StageDeckProvider, type StageDeckContextValue } from '../../Stage/StageDeckContext'

vi.mock('../../chat/docLinkTargets', () => ({
  useDocLinkTarget: () => 'file',
  clearDocLinkTargetCache: () => {},
}))

const { WikiView } = await import('../WikiView')

function page(path: string, title: string, frontMatter: Partial<WikiPage['frontMatter']> = {}): WikiPage {
  return { path, title, frontMatter: { tags: [], sources: [], ...frontMatter } }
}

const FOOTER = [
  '',
  '<!-- NAV:BEGIN -->',
  '---',
  '[Contents](toc.md) | Next: [Beta](b.md)',
  '<!-- NAV:END -->',
  '',
].join('\n')

const TEXTS: Record<string, string> = {
  'index.md': '# Home\n\nWelcome to the wiki. Start with [Alpha](wiki/a.md).\n',
  'wiki/a.md': [
    '---',
    'title: Alpha',
    'type: Module',
    '---',
    '',
    '# Alpha body',
    '',
    'See [Beta](b.md), [Beta usage](b.md#usage) and [the source](../raw/src.md).',
    FOOTER,
  ].join('\n'),
  'wiki/b.md': '# Beta body\n\n## Usage\n\nHow to use it.\n',
  'wiki/c.md': '# Gamma body\n\n[Beta](b.md)\n',
  'wiki/toc.md': '# Reading path\n',
  'wiki/attach.md': '# Attachments\n\nRead the [report](../assets/report.pdf).\n',
  'wiki/d.md': '# Delta body\n\n## Usage {#use}\n\nHow to use it.\n',
}

const INDEX: WikiIndexResult = {
  kind: 'okf',
  home: 'index.md',
  pages: [
    page('wiki/a.md', 'Alpha', { type: 'Module', sources: ['https://example.com/a', 'notes/a.txt'] }),
    page('wiki/b.md', 'Beta'),
    page('wiki/c.md', 'Gamma'),
  ],
  links: [
    { from: 'index.md', to: 'wiki/a.md', line: 3 },
    { from: 'wiki/a.md', to: 'wiki/b.md', line: 8 },
    { from: 'wiki/c.md', to: 'wiki/b.md', line: 3 },
  ],
  toc: {
    path: 'wiki/toc.md',
    parts: [
      {
        title: 'Basics',
        intro: '',
        entries: [
          { number: 1, title: 'Alpha', path: 'wiki/a.md', description: '', line: 3 },
          { number: 2, title: 'Beta', path: 'wiki/b.md', description: '', line: 4 },
        ],
      },
      { title: 'More', intro: '', entries: [{ number: 3, title: 'Gamma', path: 'wiki/c.md', description: '', line: 7 }] },
    ],
  },
}

let changeCallback: (() => void) | null = null

function makeSource(index: WikiIndexResult = INDEX) {
  const source = {
    key: 'project:p\u0000knowledge',
    index: vi.fn(async () => index),
    readPage: vi.fn(async (path: string) => {
      const text = TEXTS[path]
      if (text === undefined) throw new Error('missing')
      return text
    }),
    search: vi.fn(async () => [{ path: 'wiki/c.md', line: 1, preview: 'Gamma body' }]),
    docLocation: vi.fn((path: string) => ({ rootId: 'project:p', path: path === '' ? 'knowledge' : `knowledge/${path}` })),
    subscribe: vi.fn((onChange: () => void) => {
      changeCallback = onChange
      return () => {}
    }),
  } satisfies WikiSource
  return source
}

interface Overrides {
  path?: string
  fragment?: string
  nonce?: number
  kind?: 'karpathy' | 'okf'
  source?: ReturnType<typeof makeSource>
  history?: { canBack: boolean; canForward: boolean; onBack(): void; onForward(): void }
  onEdit?: (path: string) => void
  onOpenFullViewer?: () => void
  onOpenFile?: (path: string) => void
  deck?: StageDeckContextValue
  toolbarExtra?: ReactNode
}

function renderView(overrides: Overrides = {}) {
  const source = overrides.source ?? makeSource()
  const onNavigate = vi.fn()
  const onOpenSource = vi.fn()
  const history = overrides.history ?? { canBack: false, canForward: false, onBack: vi.fn(), onForward: vi.fn() }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = (
    <QueryClientProvider client={client}>
      <WikiView
        source={source}
        label="knowledge"
        kind={overrides.kind ?? 'okf'}
        path={overrides.path}
        fragment={overrides.fragment}
        nonce={overrides.nonce}
        onNavigate={onNavigate}
        history={history}
        onEdit={overrides.onEdit}
        onOpenSource={onOpenSource}
        onOpenFile={overrides.onOpenFile}
        onOpenFullViewer={overrides.onOpenFullViewer}
        toolbarExtra={overrides.toolbarExtra}
      />
    </QueryClientProvider>
  )
  render(overrides.deck ? <StageDeckProvider value={overrides.deck}>{view}</StageDeckProvider> : view)
  return { source, onNavigate, onOpenSource, history }
}

const hadScrollIntoView = typeof Element.prototype.scrollIntoView === 'function'
if (!hadScrollIntoView) {
  // happy-dom may not define scrollIntoView.
  Element.prototype.scrollIntoView = function () {}
}

beforeEach(() => {
  changeCallback = null
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('WikiView', () => {
  it('shows the home page first', async () => {
    const { source } = renderView()
    expect(await screen.findByText(/Welcome to the wiki/)).toBeInTheDocument()
    expect(source.readPage).toHaveBeenCalledWith('index.md')
    expect(screen.getByRole('heading', { level: 1, name: 'Index' })).toBeInTheDocument()
    expect(screen.getByTestId('wiki-breadcrumb').textContent).toBe('knowledge › index.md')
  })

  it('renders front matter as a header with badges and a Sources list, not a table', async () => {
    renderView({ path: 'wiki/a.md' })
    expect(await screen.findByText('Alpha body')).toBeInTheDocument()
    expect(screen.getAllByTestId('wiki-badge').map((b) => b.textContent)).toEqual(['Module'])
    expect(screen.getByText('Sources (2)')).toBeInTheDocument()
    expect(screen.queryByTestId('markdown-front-matter')).toBeNull()
  })

  it('the sidebar lists the reading path in parts and marks the current page', async () => {
    renderView({ path: 'wiki/b.md' })
    const sidebar = await screen.findByTestId('wiki-sidebar')
    expect(within(sidebar).getByRole('heading', { name: 'Basics' })).toBeInTheDocument()
    expect(within(sidebar).getByRole('heading', { name: 'More' })).toBeInTheDocument()
    expect(within(sidebar).getByRole('button', { name: '2. Beta' })).toHaveAttribute('aria-current', 'page')
  })

  it('a link to another page calls onNavigate with its wiki path', async () => {
    const { onNavigate } = renderView({ path: 'wiki/a.md' })
    fireEvent.click(await screen.findByRole('link', { name: 'Beta' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/b.md', undefined)
  })

  it('a link with a fragment passes the fragment', async () => {
    const { onNavigate } = renderView({ path: 'wiki/a.md' })
    fireEvent.click(await screen.findByRole('link', { name: 'Beta usage' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/b.md', 'usage')
  })

  it('a link into raw/ calls onOpenSource and does not navigate', async () => {
    const { onNavigate, onOpenSource } = renderView({ path: 'wiki/a.md' })
    fireEvent.click(await screen.findByRole('link', { name: 'the source' }))
    expect(onOpenSource).toHaveBeenCalledWith('raw/src.md')
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('a link to a non-page file calls onOpenFile with its wiki path', async () => {
    const onOpenFile = vi.fn()
    const { onNavigate, onOpenSource } = renderView({ path: 'wiki/attach.md', onOpenFile })
    fireEvent.click(await screen.findByRole('link', { name: 'report' }))
    expect(onOpenFile).toHaveBeenCalledWith('assets/report.pdf')
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onOpenSource).not.toHaveBeenCalled()
  })

  // WikiView always provides a link navigator, so the link renders live (PAN-6389);
  // with no onOpenFile the navigator declines it and the Stage deck opens it.
  it('with no onOpenFile such a link is left to the default', async () => {
    const openBeside = vi.fn()
    const deck: StageDeckContextValue = {
      deckKey: 'p',
      openOrFocusEditorPane: vi.fn(),
      openOrFocusAgentPane: vi.fn(),
      openBeside,
      openDock: vi.fn(),
    }
    const { onNavigate, onOpenSource } = renderView({ path: 'wiki/attach.md', deck })
    fireEvent.click(await screen.findByRole('link', { name: 'report' }))
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onOpenSource).not.toHaveBeenCalled()
    expect(openBeside).toHaveBeenCalledWith({ rootId: 'project:p', path: 'knowledge/assets/report.pdf', preview: true })
  })

  it('Previous and Next follow reading path order', async () => {
    const { onNavigate } = renderView({ path: 'wiki/b.md' })
    const row = await screen.findByTestId('wiki-prev-next')
    fireEvent.click(within(row).getByRole('button', { name: '← Alpha' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/a.md')
    fireEvent.click(within(row).getByRole('button', { name: 'Gamma →' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/c.md')
  })

  it('the generated footer is not rendered when the wiki has a reading path', async () => {
    renderView({ path: 'wiki/a.md' })
    expect(await screen.findByText('Alpha body')).toBeInTheDocument()
    expect(screen.queryByText('Contents')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Contents' })).toBeNull()
  })

  it('Backlinks lists the pages that link here', async () => {
    const { onNavigate } = renderView({ path: 'wiki/b.md' })
    const section = await screen.findByTestId('wiki-backlinks')
    expect(within(section).getAllByRole('button').map((b) => b.textContent)).toEqual(['Alpha', 'Gamma'])
    fireEvent.click(within(section).getByRole('button', { name: 'Gamma' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/c.md')
  })

  it('search lists matching pages and a click navigates', async () => {
    const { source, onNavigate } = renderView()
    const input = await screen.findByRole('searchbox', { name: 'Search this wiki' })
    fireEvent.change(input, { target: { value: 'gamma' } })
    fireEvent.submit(input)
    expect(source.search).toHaveBeenCalledWith('gamma')
    fireEvent.click(await screen.findByRole('button', { name: 'Gamma — Gamma body' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/c.md')
  })

  it('Back and Forward are disabled with no history and call the handlers when enabled', async () => {
    renderView()
    expect(await screen.findByRole('button', { name: 'Back' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled()
  })

  it('Back and Forward call the handlers when enabled', async () => {
    const history = { canBack: true, canForward: true, onBack: vi.fn(), onForward: vi.fn() }
    renderView({ history })
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }))
    expect(history.onBack).toHaveBeenCalledTimes(1)
    expect(history.onForward).toHaveBeenCalledTimes(1)
  })

  it('a change event refetches the index', async () => {
    const { source } = renderView()
    await screen.findByText(/Welcome to the wiki/)
    expect(source.index).toHaveBeenCalledTimes(1)
    changeCallback?.()
    await waitFor(() => expect(source.index).toHaveBeenCalledTimes(2))
  })

  it('renders toolbarExtra in the toolbar', async () => {
    renderView({ toolbarExtra: <button type="button">Extract</button> })
    const toolbar = await screen.findByTestId('wiki-toolbar')
    expect(within(toolbar).getByRole('button', { name: 'Extract' })).toBeInTheDocument()
  })

  it('Edit this page is hidden with no onEdit', async () => {
    renderView()
    await screen.findByTestId('wiki-toolbar')
    expect(screen.queryByRole('button', { name: 'Edit this page' })).toBeNull()
  })

  it('Edit this page passes the current page', async () => {
    const onEdit = vi.fn()
    renderView({ path: 'wiki/a.md', onEdit })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit this page' }))
    expect(onEdit).toHaveBeenCalledWith('wiki/a.md')
  })

  it('Full viewer shows only for an okf wiki', async () => {
    const onOpenFullViewer = vi.fn()
    renderView({ kind: 'okf', onOpenFullViewer })
    fireEvent.click(await screen.findByRole('button', { name: 'Full viewer' }))
    expect(onOpenFullViewer).toHaveBeenCalledTimes(1)
  })

  it('Full viewer is absent for a karpathy wiki', async () => {
    renderView({ kind: 'karpathy', onOpenFullViewer: vi.fn() })
    await screen.findByTestId('wiki-toolbar')
    expect(screen.queryByRole('button', { name: 'Full viewer' })).toBeNull()
  })

  it('shows the error text when a page cannot be opened', async () => {
    renderView({ path: 'wiki/missing.md' })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't open wiki/missing.md: missing")
    expect(screen.getByTestId('wiki-sidebar')).toBeInTheDocument()
  })

  it('a fragment matching no heading shows a not-found notice', async () => {
    renderView({ path: 'wiki/b.md', fragment: 'nope', nonce: 1 })
    expect(await screen.findByTestId('wiki-section-missing')).toHaveTextContent('#nope')
  })

  it('a fragment matching a legacy auto slug shows no notice', async () => {
    renderView({ path: 'wiki/b.md', fragment: 'usage', nonce: 1 })
    await screen.findByText('How to use it.')
    expect(screen.queryByTestId('wiki-section-missing')).toBeNull()
  })

  it('a fragment matching an explicit section id shows no notice and scrolls to it', async () => {
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView')
    renderView({ path: 'wiki/d.md', fragment: 'use', nonce: 1 })
    await screen.findByText('How to use it.')
    expect(screen.queryByTestId('wiki-section-missing')).toBeNull()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('no notice while the page fetch is pending', async () => {
    const source = makeSource()
    source.readPage.mockImplementation(() => new Promise<string>(() => {}))
    renderView({ source, path: 'wiki/b.md', fragment: 'nope', nonce: 1 })
    await screen.findByTestId('wiki-toolbar')
    expect(screen.queryByTestId('wiki-section-missing')).toBeNull()
  })

  it('an okf page with an explicit section id shows a copy button that copies its address', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    renderView({ path: 'wiki/d.md', kind: 'okf' })
    const heading = await screen.findByRole('heading', { name: 'Usage' })
    expect(heading).toBeInTheDocument()
    fireEvent.click(within(heading).getByRole('button', { name: 'Copy link to section use' }))
    expect(writeText).toHaveBeenCalledWith('wiki/d#use')
  })

  it('a karpathy page with an explicit section id shows no copy button', async () => {
    renderView({ path: 'wiki/d.md', kind: 'karpathy' })
    await screen.findByRole('heading', { name: 'Usage' })
    expect(screen.queryByRole('button', { name: /Copy link to section/ })).toBeNull()
  })

  it('a heading with no explicit section id shows no copy button', async () => {
    renderView({ path: 'wiki/b.md', kind: 'okf' })
    await screen.findByRole('heading', { name: 'Usage' })
    expect(screen.queryByRole('button', { name: /Copy link to section/ })).toBeNull()
  })
})
