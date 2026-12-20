import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ComponentType, CSSProperties, ReactNode } from 'react';
import { BacklogDAG, BacklogDAGViewer, RationaleSidePanel, type SequenceResponse } from '../BacklogDAG';

vi.mock('reactflow/dist/style.css', () => ({}));

// RationaleSidePanel's Actions and pickup-gate blocks are covered by their own
// tests (BacklogIssueActions.test.tsx, PickupGateControls.test.tsx); these
// tests only care about the PLANNED flag chip, not their live queries.
vi.mock('../BacklogIssueActions', () => ({ BacklogIssueActions: () => null }));
vi.mock('../PickupGateControls', () => ({
  PickupGateControls: (props: { host?: string }) => <div data-testid="mock-pickup-controls" data-host={props.host ?? ''} />,
}));

vi.mock('@dagrejs/dagre', () => ({
  default: {
    graphlib: {
      Graph: class {
        setGraph() {}
        setDefaultEdgeLabel() {}
        setNode() {}
        setEdge() {}
        node() { return { x: 100, y: 100 }; }
      },
    },
    layout: () => {},
  },
}));

vi.mock('reactflow', () => ({
  default: ({ nodes, edges, nodeTypes }: { nodes: Array<{ id: string; type?: string; data: unknown }>; edges: Array<{ id: string; style?: CSSProperties }>; nodeTypes: Record<string, ComponentType<{ data: unknown }>> }) => (
    <div data-testid="react-flow">
      {nodes.map((node) => {
        const NodeComponent = nodeTypes[node.type ?? ''];
        return NodeComponent ? <NodeComponent key={node.id} data={node.data} /> : null;
      })}
      {edges.map((edge) => (
        <div
          key={edge.id}
          data-testid={`edge-${edge.id}`}
          data-stroke={String(edge.style?.stroke ?? '')}
          data-stroke-width={String(edge.style?.strokeWidth ?? '')}
          data-stroke-dasharray={String(edge.style?.strokeDasharray ?? '')}
        />
      ))}
    </div>
  ),
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  Controls: () => null,
  Handle: () => null,
  MarkerType: { ArrowClosed: 'arrowclosed' },
  Position: { Top: 'top', Bottom: 'bottom' },
  useNodesState: (nodes: unknown[]) => [nodes, vi.fn(), vi.fn()],
  useEdgesState: (edges: unknown[]) => [edges, vi.fn(), vi.fn()],
}));

function node(issueId: string, over: Partial<SequenceResponse['nodes'][number]> = {}): SequenceResponse['nodes'][number] {
  return {
    issueId,
    title: issueId,
    rank: 1,
    size: 'M',
    importance: 'medium',
    score: 50,
    condition: 'ok',
    dependsOn: [],
    why: '',
    gate: 'auto',
    planning: 'auto',
    inPipeline: false,
    ...over,
  };
}

describe('BacklogDAG epic rendering', () => {
  it('renders an epic node with an EPIC chip and a contains edge with membership styling', () => {
    const data: SequenceResponse = {
      nodes: [
        node('PAN-2075', { isEpic: true, rank: 1 }),
        node('PAN-2076', { rank: 2 }),
      ],
      edges: [
        { from: 'PAN-2075', to: 'PAN-2076', type: 'contains' },
      ],
    };

    const { container } = render(<BacklogDAG data={data} />);

    expect(screen.getByText('EPIC')).toBeTruthy();
    expect(container.querySelector('.node.epic')).toBeTruthy();
    const edge = screen.getByTestId('edge-e-0-PAN-2075-PAN-2076');
    expect(edge.getAttribute('data-stroke')).toContain('var(--primary)');
    expect(edge.getAttribute('data-stroke-width')).toBe('1.2');
    expect(edge.getAttribute('data-stroke-dasharray')).toBe('2 5');
  });

  it('renders an unblocks edge solid and a contains edge dashed "2 5" (frontend-edge-cleanup.ac3)', () => {
    const data: SequenceResponse = {
      nodes: [node('PAN-1', { rank: 1 }), node('PAN-2', { rank: 2, isEpic: true }), node('PAN-3', { rank: 3 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks' },
        { from: 'PAN-2', to: 'PAN-3', type: 'contains' },
      ],
    };

    render(<BacklogDAG data={data} />);

    const unblocksEdge = screen.getByTestId('edge-e-0-PAN-1-PAN-2');
    expect(unblocksEdge.getAttribute('data-stroke-dasharray')).toBe('');
    const containsEdge = screen.getByTestId('edge-e-1-PAN-2-PAN-3');
    expect(containsEdge.getAttribute('data-stroke-dasharray')).toBe('2 5');
  });
});

describe('BacklogDAGViewer ignores dismissed edges (review finding: FR-31 gap)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not draw a dismissed edge it fetched from the API', async () => {
    const data: SequenceResponse = {
      nodes: [node('PAN-1', { rank: 1 }), node('PAN-2', { rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks' },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', dismissed: true },
      ],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => data }));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <BacklogDAGViewer />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('edge-e-0-PAN-1-PAN-2')).toBeInTheDocument());
    expect(screen.queryByTestId('edge-e-1-PAN-2-PAN-1')).toBeNull();
  });
});

function withQueryClient(children: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe('RationaleSidePanel PLANNED flag (PAN-5928)', () => {
  it("shows '✓ PLANNED' and never '✓ READY' for a spec-backed node (ac1)", () => {
    const n = node('PAN-1', { ready: true, state: { ready: false, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' } });

    render(withQueryClient(<RationaleSidePanel node={n} onClose={() => {}} />));

    expect(screen.getByText('✓ PLANNED')).toBeTruthy();
    expect(screen.queryByText('✓ READY')).toBeNull();
  });

  it("shows 'not yet planned' for a node with no flags (ac2)", () => {
    const n = node('PAN-2', { ready: false });

    render(withQueryClient(<RationaleSidePanel node={n} onClose={() => {}} />));

    expect(screen.getByText('not yet planned')).toBeTruthy();
  });
});

describe('RationaleSidePanel pickup and navigation (PAN-6327)', () => {
  it('renders the Pickup heading and the pickup panel on the backlog host', () => {
    render(withQueryClient(<RationaleSidePanel node={node('PAN-3', {})} onClose={() => {}} />));
    expect(screen.getByText('Pickup')).toBeTruthy();
    expect(screen.getByTestId('mock-pickup-controls')).toHaveAttribute('data-host', 'backlog');
  });

  it('labels the navigation Stage, Overlay and Tracker without glyphs', () => {
    const onIssueAction = vi.fn();
    render(withQueryClient(<RationaleSidePanel node={node('PAN-4', {})} onClose={() => {}} onIssueAction={onIssueAction} />));
    for (const [name, mode] of [['Stage', 'panel'], ['Overlay', 'modal'], ['Tracker', 'browser']] as const) {
      const button = screen.getByRole('button', { name });
      expect(button.textContent).toBe(name);
      fireEvent.click(button);
      expect(onIssueAction).toHaveBeenLastCalledWith('PAN-4', mode);
    }
  });
});
