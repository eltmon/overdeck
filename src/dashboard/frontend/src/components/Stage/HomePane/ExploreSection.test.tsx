import type { ArchMapListResponse, WikiRef } from '@overdeck/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ wikiRoots: vi.fn(), openPath: vi.fn() }))
vi.mock('../../wiki/wiki-rpc', () => ({ wikiRoots: mocks.wikiRoots, wikiIndex: vi.fn() }))
vi.mock('../../home/advanced/homeLinks', () => ({ openPath: mocks.openPath }))

const { ArchitectureHomeCard } = await import('../../arch-map/ArchitectureHomeCard')
const { ExploreSection } = await import('./ExploreSection')
const { KnowledgeHomeCard } = await import('./KnowledgeHomeCard')
const { TimelapseHomeCard } = await import('./TimelapseHomeCard')

const WIKI: WikiRef = { rootId: 'project:p', basePath: 'docs/wiki', kind: 'karpathy', label: 'wiki' }
const BUNDLE: WikiRef = { rootId: 'knowledge:p', basePath: '', kind: 'okf', label: 'p-knowledge' }
const map = (name: string) => ({ name, title: null, file: `/p/.pan/maps/${name}.map.json`, boxes: 7, edges: 6, errors: [] })

function renderExplore(maps: ArchMapListResponse['maps']) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ projectKey: 'p', defaultMap: maps[0]?.name ?? null, maps } satisfies ArchMapListResponse)))
  const handlers = { onBrowse: vi.fn(), onOpenMap: vi.fn(), onOpen: vi.fn() }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ExploreSection>
        <KnowledgeHomeCard projectKey="p" onBrowse={handlers.onBrowse} />
        <ArchitectureHomeCard projectKey="p" onOpenMap={handlers.onOpenMap} />
        <TimelapseHomeCard onOpen={handlers.onOpen} />
      </ExploreSection>
    </QueryClientProvider>,
  )
  return handlers
}

beforeEach(() => {
  vi.clearAllMocks()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ExploreSection (PAN-6898)', () => {
  it('holds one row for each wiki and map, then the timelapse, and each action works', async () => {
    mocks.wikiRoots.mockResolvedValue({ wikis: [WIKI, BUNDLE] })
    const h = renderExplore([map('architecture'), map('pipeline')])
    const explore = within(screen.getByRole('region', { name: 'Explore' }))

    const wikis = await explore.findAllByTestId('knowledge-wiki')
    const maps = await explore.findAllByTestId('architecture-map-row')
    expect(wikis).toHaveLength(2)
    expect(maps).toHaveLength(2)
    expect(maps[0]).toHaveTextContent('architecture · 7 boxes · 6 edges · default')

    fireEvent.click(within(wikis[0]!).getByRole('button', { name: 'Browse' }))
    expect(h.onBrowse).toHaveBeenCalledWith(WIKI)
    fireEvent.click(within(wikis[1]!).getByRole('button', { name: 'Full viewer' }))
    expect(mocks.openPath).toHaveBeenCalledWith('/knowledge')
    fireEvent.click(within(maps[1]!).getByRole('button', { name: 'Open map' }))
    expect(h.onOpenMap).toHaveBeenCalledWith('pipeline')
    const timelapse = explore.getByRole('button', { name: 'Open timelapse' })
    expect(timelapse).toHaveTextContent(/^Open$/)
    fireEvent.click(timelapse)
    expect(h.onOpen).toHaveBeenCalledTimes(1)
  })

  it('says how to draft a map when there is none', async () => {
    mocks.wikiRoots.mockResolvedValue({ wikis: [] })
    renderExplore([])
    const command = await screen.findByText('pan map generate')
    expect(command).toHaveAttribute('title', 'Run this to draft a map in .pan/maps/')
    expect(screen.getByText('no map yet')).toBeInTheDocument()
  })
})
