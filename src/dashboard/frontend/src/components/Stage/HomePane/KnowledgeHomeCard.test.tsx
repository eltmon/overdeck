import type { WikiRef } from '@overdeck/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ wikiRoots: vi.fn(), openPath: vi.fn() }))

vi.mock('../../wiki/wiki-rpc', () => ({ wikiRoots: mocks.wikiRoots, wikiIndex: vi.fn() }))
vi.mock('../../home/advanced/homeLinks', () => ({ openPath: mocks.openPath }))

const { KnowledgeHomeCard } = await import('./KnowledgeHomeCard')

const DOCS: WikiRef = { rootId: 'project:p', basePath: 'docs/wiki', kind: 'karpathy', label: 'wiki' }
const BUNDLE: WikiRef = { rootId: 'knowledge:p', basePath: '', kind: 'okf', label: 'p-knowledge' }

function renderCard() {
  const onBrowse = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <KnowledgeHomeCard projectKey="p" onBrowse={onBrowse} />
    </QueryClientProvider>,
  )
  return { onBrowse, ...view }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('KnowledgeHomeCard', () => {
  it('renders nothing for a project with no wiki', async () => {
    mocks.wikiRoots.mockResolvedValue({ wikis: [] })
    const { container } = renderCard()
    await waitFor(() => expect(mocks.wikiRoots).toHaveBeenCalledWith('project:p'))
    expect(container).toBeEmptyDOMElement()
  })

  it('lists a wiki and a bundle with their badges', async () => {
    mocks.wikiRoots.mockResolvedValue({ wikis: [DOCS, BUNDLE] })
    renderCard()
    const rows = await screen.findAllByTestId('knowledge-wiki')
    expect(screen.getByRole('region', { name: 'Knowledge' })).toBeInTheDocument()
    expect(within(rows[0]).getByText('wiki')).toBeInTheDocument()
    expect(within(rows[0]).getByText('Wiki')).toBeInTheDocument()
    expect(within(rows[1]).getByText('p-knowledge')).toBeInTheDocument()
    expect(within(rows[1]).getByText('OKF bundle')).toBeInTheDocument()
  })

  it('Browse calls onBrowse with the wiki', async () => {
    mocks.wikiRoots.mockResolvedValue({ wikis: [DOCS, BUNDLE] })
    const { onBrowse } = renderCard()
    const rows = await screen.findAllByTestId('knowledge-wiki')
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Browse' }))
    expect(onBrowse).toHaveBeenCalledWith(BUNDLE)
  })

  it('Full viewer shows only for an okf wiki', async () => {
    mocks.wikiRoots.mockResolvedValue({ wikis: [DOCS, BUNDLE] })
    renderCard()
    const rows = await screen.findAllByTestId('knowledge-wiki')
    expect(within(rows[0]).queryByRole('button', { name: 'Full viewer' })).toBeNull()
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Full viewer' }))
    expect(mocks.openPath).toHaveBeenCalledWith('/knowledge')
  })
})
