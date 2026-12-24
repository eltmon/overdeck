import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DagRenderer, layoutDag, type DagEdge, type DagNode } from '../DagRenderer';
import { largePlan, waiting } from './dagPlans';

afterEach(cleanup);

const nodes: DagNode[] = [
  { id: 'a', title: 'design the storage', status: 'done' },
  { id: 'b', title: 'write the docs', status: 'done' },
  { id: 'c', title: 'wire the dispatch', status: 'done' },
  { id: 'd', title: 'read door', status: 'done' },
  { id: 'e', title: 'write door', status: 'in-progress' },
  { id: 'f', title: 'editable toggle', status: 'waiting' },
];
const edges: DagEdge[] = [
  { from: 'a', to: 'c' },
  { from: 'a', to: 'd' },
  { from: 'c', to: 'e' },
  { from: 'd', to: 'e' },
  { from: 'e', to: 'f' },
];

describe('layoutDag (PAN-2400)', () => {
  it('assigns strictly increasing ranks along every edge (arrows always point right)', () => {
    const { positioned } = layoutDag(nodes, edges);
    const byId = new Map(positioned.map((n) => [n.id, n]));
    for (const edge of edges) {
      expect(byId.get(edge.from)!.rank).toBeLessThan(byId.get(edge.to)!.rank);
      expect(byId.get(edge.from)!.x).toBeLessThan(byId.get(edge.to)!.x);
    }
  });

  it('never overlaps nodes and bounds fit every node (fit-to-container zoom)', () => {
    const { positioned, width, height } = layoutDag(nodes, edges);
    for (const node of positioned) {
      expect(node.x).toBeGreaterThanOrEqual(0);
      expect(node.y).toBeGreaterThanOrEqual(0);
      expect(node.x + 176).toBeLessThanOrEqual(width);
      expect(node.y + 54).toBeLessThanOrEqual(height);
    }
    for (const a of positioned) {
      for (const b of positioned) {
        if (a.id === b.id) continue;
        const overlap = Math.abs(a.x - b.x) < 176 && Math.abs(a.y - b.y) < 54;
        expect(overlap).toBe(false);
      }
    }
  });

  it('degrades gracefully on a cycle instead of hanging', () => {
    const cyclic: DagEdge[] = [...edges, { from: 'f', to: 'a' }];
    expect(() => layoutDag(nodes, cyclic)).not.toThrow();
  });
});

const chain = waiting(9);
const fan = waiting(13);
const plans: Array<{ name: string; nodes: DagNode[]; edges: DagEdge[]; ranks: number }> = [
  { name: 'one item', nodes: waiting(1), edges: [], ranks: 1 },
  { name: 'a chain of 9', nodes: chain, edges: chain.slice(1).map((node, i) => ({ from: `n${i}`, to: node.id })), ranks: 9 },
  { name: 'one item that 12 wait for', nodes: fan, edges: fan.slice(1).map((node) => ({ from: 'n0', to: node.id })), ranks: 2 },
  { name: '56 items with 120 links', ...largePlan(), ranks: 11 },
];

describe('layoutDag sizes (PAN-7200)', () => {
  for (const plan of plans) {
    it(`lays out ${plan.name} with links forward and boxes apart`, () => {
      const { positioned, width, height } = layoutDag(plan.nodes, plan.edges);
      expect(positioned).toHaveLength(plan.nodes.length);
      expect(new Set(positioned.map((node) => node.rank)).size).toBe(plan.ranks);
      const byId = new Map(positioned.map((node) => [node.id, node]));
      for (const edge of plan.edges) expect(byId.get(edge.from)!.x + 176).toBeLessThan(byId.get(edge.to)!.x);
      for (const a of positioned) {
        expect(a.x).toBeGreaterThanOrEqual(0);
        expect(a.y).toBeGreaterThanOrEqual(0);
        expect(a.x + 176).toBeLessThanOrEqual(width);
        expect(a.y + 54).toBeLessThanOrEqual(height);
        for (const b of positioned) {
          if (a.id !== b.id) expect(Math.abs(a.x - b.x) < 176 && Math.abs(a.y - b.y) < 54).toBe(false);
        }
      }
    });
  }

  it('returns the exact sizes of the simple plans', () => {
    const sizes = plans.slice(0, 3).map((plan) => {
      const { width, height } = layoutDag(plan.nodes, plan.edges);
      return [width, height];
    });
    expect(sizes).toEqual([[212, 90], [2356, 90], [480, 970]]);
  });
});

describe('DagRenderer text size (PAN-7200)', () => {
  const two = { nodes: waiting(2), edges: [{ from: 'n0', to: 'n1' }] };

  it('draws the same map as before without the new prop', () => {
    const { container } = render(<DagRenderer {...two} />);
    expect(container.querySelector('svg')).toHaveAttribute('viewBox', '0 0 480 90');
    expect(container.querySelector('.stroke-muted-foreground path')).toHaveAttribute('d', 'M 194 45 C 238.5 45, 238.5 45, 283 45');
    expect(container.querySelector('text.fill-muted-foreground')).toHaveAttribute('font-size', '10');
  });

  it('draws the line under the title at the given size', () => {
    const { container } = render(<DagRenderer {...two} subtitleSize={11} />);
    expect(container.querySelector('text.fill-muted-foreground')).toHaveAttribute('font-size', '11');
  });
});
