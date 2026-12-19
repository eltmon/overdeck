import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArchMapListResponse, ArchMapSummary } from '@overdeck/contracts'
import { ArchitectureHomeCard } from '../ArchitectureHomeCard'

const summary = (name: string, errors: string[] = []): ArchMapSummary => ({
  name,
  title: name === 'architecture' ? 'Overview' : null,
  file: `/p/.pan/maps/${name}.map.json`,
  boxes: 7,
  edges: 6,
  errors,
})

let answer: () => Response
const fetchMock = vi.fn(async () => answer())
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderCard(list: ArchMapListResponse | null, status = 200) {
  answer = () => (list ? json(list) : json({ error: 'list-failed' }, status))
  const onOpenMap = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(createElement(QueryClientProvider, { client }, createElement(ArchitectureHomeCard, { projectKey: 'ovd', onOpenMap })))
  return { onOpenMap, view }
}

describe('ArchitectureHomeCard (PAN-6725 FR-8)', () => {
  it("lists the maps, marks the default and opens it as null", async () => {
    const { onOpenMap } = renderCard({ projectKey: 'ovd', defaultMap: 'architecture', maps: [summary('architecture'), summary('pipeline')] })
    const rows = await screen.findAllByTestId('architecture-map-row')
    expect(rows).toHaveLength(2)
    expect(rows.filter((row) => row.textContent?.includes('default'))).toHaveLength(1)
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Open map' }))
    expect(onOpenMap).toHaveBeenLastCalledWith(null)
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Open map' }))
    expect(onOpenMap).toHaveBeenLastCalledWith('pipeline')
  })

  it('explains pan map generate with no maps, and shows an invalid map without Open map', async () => {
    renderCard({ projectKey: 'ovd', defaultMap: null, maps: [] })
    expect(await screen.findByText('pan map generate')).toBeInTheDocument()
    cleanup()
    renderCard({ projectKey: 'ovd', defaultMap: null, maps: [summary('broken', ['boxes[0].kind: unknown kind'])] })
    const row = await screen.findByTestId('architecture-map-row')
    expect(row.textContent).toContain('invalid:')
    expect(within(row).queryByRole('button', { name: 'Open map' })).toBeNull()
  })

  it('renders nothing, and does not throw, when the list answers 200 with an unexpected body', async () => {
    answer = () => json({})
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(createElement(QueryClientProvider, { client }, createElement(ArchitectureHomeCard, { projectKey: 'ovd', onOpenMap: vi.fn() })))
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(view.container.innerHTML).toBe('')
  })

  it('renders nothing when the list fetch fails', async () => {
    const { view } = renderCard(null, 500)
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(view.container.innerHTML).toBe('')
  })
})
