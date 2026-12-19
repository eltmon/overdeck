/**
 * PAN-6725 WI-6: the architecture map tab — empty state, no impact request
 * without inputs, one request with inputs, route errors, the default-name
 * normalization and the 200-row cap of the Unmapped list.
 */
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EMPTY_IMPACT_INPUTS,
  type ArchMap,
  type ArchMapListResponse,
  type ImpactInputs,
  type ImpactViewBox,
  type ImpactViewChange,
  type MapImpactResponse,
} from '@overdeck/contracts'
import { usePanesStore, selectPanesForWorkspace } from '../../../lib/panesStore'
import { archMapPaneSpec } from '../archMapPaneSpec'
import { ArchMapPane } from '../ArchMapPane'

vi.mock('../ArchMapCanvas', () => ({
  ArchMapCanvas: ({ map, impact }: { map: ArchMap; impact: ImpactViewBox[] | null }) => (
    <div data-testid="stub-canvas">
      {map.boxes.map((box) => (
        <span key={box.id} data-box-id={box.id} data-state={impact?.find((entry) => entry.boxId === box.id)?.state ?? 'untouched'} />
      ))}
    </div>
  ),
}))

const WS = 'overdeck'

const MAP: ArchMap = {
  version: 1,
  name: 'architecture',
  title: 'Demo',
  boxes: [
    { id: 'cli', label: 'CLI', paths: [{ globs: ['src/cli/**'] }] },
    { id: 'lib', label: 'Library', paths: [{ globs: ['src/lib/**'] }] },
  ],
}

const LIST: ArchMapListResponse = {
  projectKey: 'ovd',
  defaultMap: 'architecture',
  maps: [{ name: 'architecture', title: 'Demo', file: '/p/.pan/maps/architecture.map.json', boxes: 2, edges: 0, errors: [] }],
}

function change(path: string): ImpactViewChange {
  return {
    state: 'made',
    repo: 'overdeck',
    path,
    absolutePath: null,
    source: { kind: 'commit', repo: 'overdeck', sha: '0123456789abcdef', subject: 'Change', authoredAt: '2026-12-01T00:00:00Z' },
    open: null,
  }
}

function impactResponse(over: Partial<MapImpactResponse> = {}): MapImpactResponse {
  return {
    projectKey: 'ovd',
    map: { name: 'architecture', title: 'Demo', file: '/p/.pan/maps/architecture.map.json' },
    generatedAt: '2026-12-19T00:00:00.000Z',
    inputs: { ...EMPTY_IMPACT_INPUTS, issues: ['PAN-1'] },
    boxes: [
      { boxId: 'cli', label: 'CLI', state: 'in_progress', counts: { made: 0, in_progress: 2, proposed: 0 }, changes: [] },
      { boxId: 'lib', label: 'Library', state: 'proposed', counts: { made: 0, in_progress: 0, proposed: 1 }, changes: [] },
    ],
    unmapped: [],
    warnings: [],
    ...over,
  }
}

let routes: Record<string, () => Response>
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input)
  const handler = Object.entries(routes)
    .sort(([a], [b]) => b.length - a.length)
    .find(([prefix]) => url.startsWith(prefix))?.[1]
  return handler ? handler() : new Response('{}', { status: 404 })
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const calledUrls = () => fetchMock.mock.calls.map(([input]) => String(input))

beforeEach(() => {
  routes = {}
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(WS)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function openPane(mapName: string | null, inputs?: ImpactInputs) {
  const paneId = usePanesStore.getState().addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName, ...(inputs ? { inputs } : {}) }))
  return () => selectPanesForWorkspace(WS)(usePanesStore.getState()).find((p) => p.paneId === paneId)!
}

function renderPane(getPane: () => ReturnType<ReturnType<typeof openPane>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ctx = { workspaceId: WS, openPane: vi.fn() }
  render(createElement(QueryClientProvider, { client }, createElement(ArchMapPane, { pane: getPane(), ctx })))
}

describe('ArchMapPane (PAN-6725)', () => {
  it('shows the empty state and asks nothing else when the project has no maps', async () => {
    routes['/api/projects/ovd/maps'] = () => json({ projectKey: 'ovd', maps: [], defaultMap: null })
    renderPane(openPane(null))
    expect(await screen.findByText('This project has no architecture maps yet')).toBeInTheDocument()
    expect(calledUrls()).toEqual(['/api/projects/ovd/maps'])
  })

  it('draws the default map untouched and never asks the impact route with no inputs', async () => {
    routes['/api/projects/ovd/maps'] = () => json(LIST)
    routes['/api/projects/ovd/maps/architecture'] = () => json({ projectKey: 'ovd', map: MAP, file: LIST.maps[0].file })
    renderPane(openPane(null))
    expect(await screen.findByText('Add an issue, or pick Changed since, to see what changed.')).toBeInTheDocument()
    expect(await screen.findByTestId('stub-canvas')).toBeInTheDocument()
    expect(calledUrls()).toContain('/api/projects/ovd/maps/architecture')
    expect(calledUrls().some((url) => url.includes('/map-impact'))).toBe(false)
  })

  it("asks the impact route once and hands the canvas each box's state unchanged", async () => {
    routes['/api/projects/ovd/maps'] = () => json(LIST)
    routes['/api/projects/ovd/maps/architecture'] = () => json({ projectKey: 'ovd', map: MAP, file: LIST.maps[0].file })
    routes['/api/projects/ovd/map-impact'] = () => json(impactResponse())
    renderPane(openPane(null, { ...EMPTY_IMPACT_INPUTS, issues: ['PAN-1'] }))
    await waitFor(() => {
      expect(document.querySelector('[data-box-id="cli"]')?.getAttribute('data-state')).toBe('in_progress')
    })
    expect(document.querySelector('[data-box-id="lib"]')?.getAttribute('data-state')).toBe('proposed')
    expect(calledUrls().filter((url) => url.includes('/map-impact'))).toEqual(['/api/projects/ovd/map-impact?issue=PAN-1'])
  })

  it("shows the impact route's input errors in an alert", async () => {
    routes['/api/projects/ovd/maps'] = () => json(LIST)
    routes['/api/projects/ovd/maps/architecture'] = () => json({ projectKey: 'ovd', map: MAP, file: LIST.maps[0].file })
    routes['/api/projects/ovd/map-impact'] = () => json({ error: 'invalid-input', errors: ['since takes 24h, 7d or a date'] }, 400)
    renderPane(openPane(null, { ...EMPTY_IMPACT_INPUTS, since: 'yesterday' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('since takes')
    expect(screen.getByTestId('stub-canvas')).toBeInTheDocument()
  })

  it('stores the default map as null once the list answers', async () => {
    routes['/api/projects/ovd/maps'] = () => json(LIST)
    routes['/api/projects/ovd/maps/architecture'] = () => json({ projectKey: 'ovd', map: MAP, file: LIST.maps[0].file })
    const getPane = openPane('architecture')
    renderPane(getPane)
    await waitFor(() => expect(getPane().archMapName).toBeNull())
  })

  it('shows a load message instead of crashing when the list body has an unexpected shape', async () => {
    routes['/api/projects/ovd/maps'] = () => json({})
    renderPane(openPane(null))
    expect(await screen.findByText(/Couldn.t load the architecture maps \(unexpected response\)/)).toBeInTheDocument()
  })

  it('caps the Unmapped list at 200 rows', async () => {
    routes['/api/projects/ovd/maps'] = () => json(LIST)
    routes['/api/projects/ovd/maps/architecture'] = () => json({ projectKey: 'ovd', map: MAP, file: LIST.maps[0].file })
    routes['/api/projects/ovd/map-impact'] = () =>
      json(impactResponse({ unmapped: Array.from({ length: 205 }, (_, i) => change(`docs/file-${i}.md`)) }))
    renderPane(openPane(null, { ...EMPTY_IMPACT_INPUTS, issues: ['PAN-1'] }))
    expect(await screen.findByText('and 5 more')).toBeInTheDocument()
    expect(screen.getAllByTestId('arch-map-unmapped-row')).toHaveLength(200)
  })
})
