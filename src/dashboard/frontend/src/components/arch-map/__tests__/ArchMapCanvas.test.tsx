import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ComponentType } from 'react'
import type { ArchMap, ImpactViewBox } from '@overdeck/contracts'
import { ArchMapCanvas } from '../ArchMapCanvas'

vi.mock('reactflow/dist/style.css', () => ({}))

vi.mock('reactflow', () => ({
  default: ({ nodes, edges, nodeTypes }: {
    nodes: Array<{ id: string; type?: string; data: unknown }>
    edges: Array<{ id: string; label?: string }>
    nodeTypes: Record<string, ComponentType<{ data: unknown }>>
  }) => (
    <div data-testid="react-flow">
      {nodes.map((node) => {
        const NodeComponent = nodeTypes[node.type ?? '']
        return NodeComponent ? <NodeComponent key={node.id} data={node.data} /> : null
      })}
      {edges.map((edge) => <span key={edge.id}>{edge.label}</span>)}
    </div>
  ),
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  Controls: () => null,
  Handle: () => null,
  MarkerType: { ArrowClosed: 'arrowclosed' },
  Position: { Left: 'left', Right: 'right' },
}))

const MAP: ArchMap = {
  version: 1,
  name: 'architecture',
  title: 'Demo',
  groups: [{ id: 'surface', label: 'Surfaces' }],
  boxes: [
    { id: 'cli', label: 'CLI', group: 'surface', kind: 'module', paths: [{ globs: ['src/cli/**'] }] },
    { id: 'docs', label: 'Docs', group: 'surface', paths: [{ globs: ['docs/**'] }] },
    { id: 'server', label: 'Server', paths: [{ globs: ['src/server/**'] }] },
  ],
  edges: [{ from: 'cli', to: 'server', label: 'HTTP' }],
}

const IMPACT: ImpactViewBox[] = [
  {
    boxId: 'cli',
    label: 'CLI',
    state: 'made',
    counts: { made: 3, in_progress: 1, proposed: 0 },
    changes: [
      {
        state: 'proposed',
        repo: 'overdeck',
        path: 'src/cli/a.ts',
        absolutePath: null,
        source: { kind: 'plan-item', issueId: 'PAN-1', plan: 'p.json', itemId: 'a', itemTitle: 'A' },
        open: null,
      },
    ],
  },
]

const boxButton = (id: string) => screen.getAllByTestId('arch-map-box').find((el) => el.getAttribute('data-box-id') === id)!

describe('ArchMapCanvas (PAN-6725)', () => {
  it("renders the impact route's headline state, never one derived from the changes", () => {
    render(<ArchMapCanvas map={MAP} impact={IMPACT} selectedBoxId={null} onSelectBox={() => {}} />)
    const cli = boxButton('cli')
    expect(cli.getAttribute('data-state')).toBe('made')
    expect(cli.textContent).toContain('3 made · 1 in progress')
  })

  it('shows boxes with no impact entry as untouched, and every box when impact is null', () => {
    const { unmount } = render(<ArchMapCanvas map={MAP} impact={IMPACT} selectedBoxId={null} onSelectBox={() => {}} />)
    expect(boxButton('docs').getAttribute('data-state')).toBe('untouched')
    expect(boxButton('docs').textContent).toContain('no changes')
    unmount()
    render(<ArchMapCanvas map={MAP} impact={null} selectedBoxId={null} onSelectBox={() => {}} />)
    expect(screen.getAllByTestId('arch-map-box').map((el) => el.getAttribute('data-state'))).toEqual(['untouched', 'untouched', 'untouched'])
  })

  it('calls onSelectBox with the clicked box id', () => {
    const onSelectBox = vi.fn()
    render(<ArchMapCanvas map={MAP} impact={null} selectedBoxId={null} onSelectBox={onSelectBox} />)
    fireEvent.click(boxButton('server'))
    expect(onSelectBox).toHaveBeenCalledWith('server')
  })

  it('draws edge labels and region labels', () => {
    render(<ArchMapCanvas map={MAP} impact={null} selectedBoxId={null} onSelectBox={() => {}} />)
    expect(screen.getByText('HTTP')).toBeInTheDocument()
    expect(screen.getByText('Surfaces')).toBeInTheDocument()
    expect(screen.getByText('Other')).toBeInTheDocument()
  })
})
