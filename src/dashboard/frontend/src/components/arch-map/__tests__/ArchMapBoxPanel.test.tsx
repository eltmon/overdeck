/**
 * PAN-6725 WI-8: the box side panel — groups, Open, the disabled Open of a
 * file this machine does not have — and the pane-level click-through: click a
 * box, then Open, and the file opens beside the architecture map tab.
 */
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EMPTY_IMPACT_INPUTS,
  type ArchMap,
  type ArchMapBox,
  type ImpactViewBox,
  type ImpactViewChange,
  type MapImpactResponse,
} from '@overdeck/contracts'
import { usePanesStore, selectPanesForWorkspace } from '../../../lib/panesStore'
import { StageDeckProvider, type StageDeckContextValue } from '../../Stage/StageDeckContext'
import { ArchMapBoxPanel } from '../ArchMapBoxPanel'
import { ArchMapPane } from '../ArchMapPane'
import { archMapPaneSpec } from '../archMapPaneSpec'
import { changeMeta } from '../changeMeta'

vi.mock('../ArchMapCanvas', () => ({
  ArchMapCanvas: ({ map, onSelectBox }: { map: ArchMap; onSelectBox(id: string): void }) => (
    <div data-testid="stub-canvas">
      {map.boxes.map((box) => (
        <button key={box.id} type="button" data-box-id={box.id} onClick={() => onSelectBox(box.id)}>
          {box.label}
        </button>
      ))}
    </div>
  ),
}))

const MAP_BOX: ArchMapBox = { id: 'cli', label: 'CLI', kind: 'module', description: 'The pan command', paths: [{ globs: ['src/cli/**'] }] }

const CHANGES: ImpactViewChange[] = [
  {
    state: 'made',
    repo: 'overdeck',
    path: 'src/cli/c.ts',
    absolutePath: null,
    source: { kind: 'commit', repo: 'overdeck', sha: 'abcdef0123456789', subject: 'Fix', authoredAt: '2026-12-01T00:00:00Z' },
    open: null,
  },
  {
    state: 'in_progress',
    repo: 'overdeck',
    path: 'src/cli/u.ts',
    absolutePath: null,
    source: { kind: 'workspace', issueId: 'PAN-1', repo: 'overdeck', workspace: '/w', uncommitted: true },
    open: { rootId: 'issue:PAN-1', path: 'src/cli/u.ts' },
  },
  {
    state: 'in_progress',
    repo: 'overdeck',
    path: 'src/cli/w.ts',
    absolutePath: null,
    source: { kind: 'workspace', issueId: 'PAN-1', repo: 'overdeck', workspace: '/w', uncommitted: false },
    open: { rootId: 'issue:PAN-1', path: 'src/cli/w.ts' },
  },
  {
    state: 'in_progress',
    repo: 'overdeck',
    path: 'src/cli/a.ts',
    absolutePath: null,
    source: { kind: 'pull-request', issueId: 'PAN-1', repo: 'overdeck', url: 'https://github.com/o/r/pull/6746', state: 'open' },
    open: { rootId: 'issue:PAN-1', path: 'src/cli/a.ts' },
  },
  {
    state: 'proposed',
    repo: 'overdeck',
    path: 'src/cli/p.ts',
    absolutePath: null,
    source: { kind: 'plan-item', issueId: 'PAN-1', plan: 'p.json', itemId: 'a', itemTitle: 'Add the flag' },
    open: { rootId: 'issue:PAN-1', path: 'src/cli/p.ts' },
  },
]

const BOX: ImpactViewBox = { boxId: 'cli', label: 'CLI', state: 'made', counts: { made: 1, in_progress: 3, proposed: 1 }, changes: CHANGES }

afterEach(cleanup)

describe('ArchMapBoxPanel (PAN-6725 FR-5, FR-6)', () => {
  it('groups the changes by source in panel order, Committed before Uncommitted', () => {
    render(<ArchMapBoxPanel box={BOX} mapBox={MAP_BOX} onOpen={vi.fn()} onClose={vi.fn()} />)
    const headings = screen.getAllByRole('heading').map((h) => h.textContent ?? '')
    const order = ['Plan items', 'Pull requests', 'Workspace', 'Committed', 'Uncommitted', 'Commits'].map((label) =>
      headings.findIndex((text) => text.startsWith(label)),
    )
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it("opens a row's target and disables Open for a file not on this machine", () => {
    const onOpen = vi.fn()
    render(<ArchMapBoxPanel box={BOX} mapBox={MAP_BOX} onOpen={onOpen} onClose={vi.fn()} />)
    const rows = screen.getAllByTestId('arch-map-change-row')
    const prRow = rows.find((row) => row.textContent?.includes('src/cli/a.ts'))!
    fireEvent.click(within(prRow).getByRole('button', { name: 'Open' }))
    expect(onOpen).toHaveBeenCalledWith({ rootId: 'issue:PAN-1', path: 'src/cli/a.ts' })
    const commitRow = rows.find((row) => row.textContent?.includes('src/cli/c.ts'))!
    const disabled = within(commitRow).getByRole('button', { name: 'Open' })
    expect(disabled).toBeDisabled()
    expect(disabled).toHaveAttribute('title', "This file is not in this machine's checkout")
  })

  it('reads a pull request change as issue, PR number and state', () => {
    const pr: ImpactViewChange = { ...CHANGES[3], source: { kind: 'pull-request', issueId: 'PAN-1', repo: 'overdeck', url: 'https://github.com/o/r/pull/6746', state: 'merged' } }
    expect(changeMeta(pr)).toBe('PAN-1 · PR #6746 · merged')
  })

  it('says an untouched box has no changes', () => {
    render(<ArchMapBoxPanel box={null} mapBox={MAP_BOX} onOpen={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByText('No changes for these inputs.')).toBeInTheDocument()
  })
})

describe('architecture map click-through (PAN-6725 carried AC-1)', () => {
  const WS = 'overdeck'
  const MAP: ArchMap = { version: 1, name: 'architecture', title: 'Demo', boxes: [MAP_BOX] }
  const IMPACT: MapImpactResponse = {
    projectKey: 'ovd',
    map: { name: 'architecture', title: 'Demo', file: '/p/.pan/maps/architecture.map.json' },
    generatedAt: '2026-12-19T00:00:00.000Z',
    inputs: { ...EMPTY_IMPACT_INPUTS, issues: ['PAN-1'] },
    boxes: [BOX],
    unmapped: [],
    warnings: [],
  }
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/projects/ovd/map-impact')) return json(IMPACT)
    if (url === '/api/projects/ovd/maps/architecture') return json({ projectKey: 'ovd', map: MAP, file: IMPACT.map.file })
    if (url === '/api/projects/ovd/maps') {
      return json({ projectKey: 'ovd', defaultMap: 'architecture', maps: [{ name: 'architecture', title: 'Demo', file: IMPACT.map.file, boxes: 1, edges: 0, errors: [] }] })
    }
    return new Response('{}', { status: 404 })
  })

  beforeEach(() => {
    fetchMock.mockClear()
    vi.stubGlobal('fetch', fetchMock)
    localStorage.clear()
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
    usePanesStore.getState().ensureHome(WS)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('opens the file of a clicked box beside the architecture map tab', async () => {
    const paneId = usePanesStore.getState().addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null, inputs: IMPACT.inputs }))
    const pane = selectPanesForWorkspace(WS)(usePanesStore.getState()).find((p) => p.paneId === paneId)!
    const openBeside = vi.fn(() => 'code-1')
    const deck: StageDeckContextValue = { deckKey: WS, openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn(), openBeside }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(StageDeckProvider, { value: deck }, createElement(ArchMapPane, { pane, ctx: { workspaceId: WS, openPane: vi.fn() } })),
      ),
    )
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/map-impact'))).toBe(true))
    fireEvent.click(await screen.findByRole('button', { name: 'CLI' }))
    const panel = await screen.findByTestId('arch-map-box-panel')
    await waitFor(() => expect(within(panel).getAllByTestId('arch-map-change-row').length).toBe(CHANGES.length))
    const firstRow = within(panel).getAllByTestId('arch-map-change-row')[0]
    fireEvent.click(within(firstRow).getByRole('button', { name: 'Open' }))
    // Plan items come first in the panel.
    const firstOpen = CHANGES.find((change) => change.source.kind === 'plan-item')!.open!
    expect(openBeside).toHaveBeenCalledWith({ rootId: firstOpen.rootId, path: firstOpen.path, besidePaneId: paneId })
  })
})
