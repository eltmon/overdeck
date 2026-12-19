/**
 * The architecture map canvas (PAN-6725 FR-2, FR-3): one region per group and
 * one box per map box, positioned by layoutArchMap (D-6), with each touched
 * box showing the headline state the impact route returned. The view never
 * re-derives a box's state or counts from its changes (NFR-1).
 */
import ReactFlow, {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  type Edge,
  type Node,
  type NodeProps,
} from 'reactflow'
import 'reactflow/dist/style.css'
import type { ArchMap, ImpactState, ImpactViewBox } from '@overdeck/contracts'
import { IMPACT_STATE_ORDER } from '@overdeck/contracts'
import { ARCH_MAP_BOX, layoutArchMap } from './archMapLayout'
import './archMap.css'

export type BoxViewState = ImpactState | 'untouched'

export const STATE_WORDS: Record<BoxViewState, string> = {
  made: 'made',
  in_progress: 'in progress',
  proposed: 'proposed',
  untouched: 'untouched',
}

/** `3 made · 1 in progress`: the non-zero counts in precedence order; `no changes` for none. */
export function countLine(counts: Record<ImpactState, number> | null): string {
  if (!counts) return 'no changes'
  const parts = IMPACT_STATE_ORDER.filter((state) => counts[state] > 0).map((state) => `${counts[state]} ${STATE_WORDS[state]}`)
  return parts.length > 0 ? parts.join(' · ') : 'no changes'
}

export interface ArchMapCanvasProps {
  map: ArchMap
  /** The impact route's boxes; null when no inputs (every box untouched). */
  impact: ImpactViewBox[] | null
  selectedBoxId: string | null
  onSelectBox(boxId: string): void
}

interface GroupData {
  label: string
}

interface BoxData {
  id: string
  label: string
  kind: string
  state: BoxViewState
  counts: Record<ImpactState, number> | null
  selected: boolean
  onSelect(boxId: string): void
}

function ArchGroupNode({ data }: NodeProps<GroupData>) {
  return <span className="arch-map-eyebrow">{data.label}</span>
}

function ArchBoxNode({ data }: NodeProps<BoxData>) {
  return (
    <button
      type="button"
      data-testid="arch-map-box"
      data-box-id={data.id}
      data-state={data.state}
      data-selected={data.selected ? 'true' : 'false'}
      aria-label={`${data.label}: ${STATE_WORDS[data.state]}`}
      aria-pressed={data.selected}
      className="arch-map-box arch-map-state"
      style={{ width: ARCH_MAP_BOX.width, height: ARCH_MAP_BOX.height }}
      onClick={() => data.onSelect(data.id)}
    >
      <Handle type="target" position={Position.Left} className="arch-map-handle" />
      <span className="arch-map-eyebrow">{data.kind}</span>
      <span className="arch-map-box-label">{data.label}</span>
      <span className="arch-map-box-counts">{countLine(data.counts)}</span>
      <Handle type="source" position={Position.Right} className="arch-map-handle" />
    </button>
  )
}

const NODE_TYPES = { archGroup: ArchGroupNode, archBox: ArchBoxNode }

export function ArchMapCanvas({ map, impact, selectedBoxId, onSelectBox }: ArchMapCanvasProps) {
  // The React Compiler memoizes these; no manual useMemo (docs/DASHBOARD-ARCHITECTURE.md, React Compiler).
  const layout = layoutArchMap(map)
  const byId = new Map((impact ?? []).map((box) => [box.boxId, box]))
  const groupNodes: Node<GroupData>[] = layout.regions.map((region) => ({
    id: `region:${region.id}`,
    type: 'archGroup',
    position: { x: region.x, y: 0 },
    data: { label: region.label },
    className: 'arch-map-region',
    style: { width: region.width, height: region.height },
    selectable: false,
    draggable: false,
    zIndex: 0,
  }))
  const boxNodes: Node<BoxData>[] = map.boxes.map((box) => {
    const touched = byId.get(box.id)
    return {
      id: box.id,
      type: 'archBox',
      position: layout.boxes[box.id] ?? { x: 0, y: 0 },
      data: {
        id: box.id,
        label: box.label,
        kind: box.kind ?? 'box',
        state: touched ? touched.state : 'untouched',
        counts: touched ? touched.counts : null,
        selected: selectedBoxId === box.id,
        onSelect: onSelectBox,
      },
      zIndex: 1,
    }
  })
  const nodes: Node[] = [...groupNodes, ...boxNodes]

  const edges: Edge[] = (map.edges ?? []).map((edge, index) => ({
    id: `edge:${index}:${edge.from}->${edge.to}`,
    source: edge.from,
    target: edge.to,
    type: 'default',
    label: edge.label,
    markerEnd: { type: MarkerType.ArrowClosed },
    style: { stroke: 'var(--muted-foreground)' },
    labelStyle: { fill: 'var(--muted-foreground)', fontSize: 11 },
    labelBgStyle: { fill: 'var(--background)' },
  }))

  return (
    <div className="arch-map-root" style={{ width: '100%', height: '100%', position: 'relative' }}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        nodesDraggable={false}
        nodesConnectable={false}
        fitView
        fitViewOptions={{ padding: 0.1 }}
        minZoom={0.2}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.1} color="color-mix(in srgb, var(--muted-foreground) 28%, transparent)" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  )
}
