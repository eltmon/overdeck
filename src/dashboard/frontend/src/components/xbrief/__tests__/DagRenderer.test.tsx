import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DagRenderer, layoutDag, type DagDirection, type DagEdge, type DagNode } from '../DagRenderer';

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

const waiting = (count: number, prefix = 'n'): DagNode[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}`, title: `Step ${i}`, status: 'waiting' }));

/** 56 items in 11 ranks with 120 links, the size of the largest real plan (PAN-6944). */
function largePlan(): { nodes: DagNode[]; edges: DagEdge[] } {
  const sizes = [1, 12, 8, 6, 5, 5, 5, 4, 4, 3, 3];
  const all = waiting(sizes.reduce((a, b) => a + b, 0));
  let start = 0;
  const ranks = sizes.map((size) => all.slice(start, (start += size)));
  const links: DagEdge[] = [];
  // Each item waits for one item of the rank before it, which fixes its rank.
  for (let r = 1; r < ranks.length; r += 1) {
    ranks[r]!.forEach((node, i) => links.push({ from: ranks[r - 1]![i % ranks[r - 1]!.length]!.id, to: node.id }));
  }
  // Then links that skip ranks, until there are 120.
  for (let gap = 2; links.length < 120; gap += 1) {
    for (let r = gap; r < ranks.length; r += 1) {
      ranks[r]!.forEach((node, i) => {
        if (links.length < 120) links.push({ from: ranks[r - gap]![i % ranks[r - gap]!.length]!.id, to: node.id });
      });
    }
  }
  return { nodes: all, edges: links };
}

const chain = waiting(9);
const fan = waiting(13);
const plans: Array<{ name: string; nodes: DagNode[]; edges: DagEdge[]; ranks: number }> = [
  { name: 'one item', nodes: waiting(1), edges: [], ranks: 1 },
  { name: 'a chain of 9', nodes: chain, edges: chain.slice(1).map((node, i) => ({ from: `n${i}`, to: node.id })), ranks: 9 },
  { name: 'one item that 12 wait for', nodes: fan, edges: fan.slice(1).map((node) => ({ from: 'n0', to: node.id })), ranks: 2 },
  { name: '56 items with 120 links', ...largePlan(), ranks: 11 },
];
const directions: DagDirection[] = ['right', 'down'];

describe('layoutDag directions (PAN-7200)', () => {
  for (const direction of directions) {
    for (const plan of plans) {
      it(`lays out ${plan.name} ${direction}, with links forward and boxes apart`, () => {
        const { positioned, width, height } = layoutDag(plan.nodes, plan.edges, direction);
        expect(positioned).toHaveLength(plan.nodes.length);
        expect(new Set(positioned.map((node) => node.rank)).size).toBe(plan.ranks);
        const byId = new Map(positioned.map((node) => [node.id, node]));
        for (const edge of plan.edges) {
          const [from, to] = [byId.get(edge.from)!, byId.get(edge.to)!];
          if (direction === 'down') expect(from.y + 54).toBeLessThan(to.y);
          else expect(from.x + 176).toBeLessThan(to.x);
        }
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
  }

  it('returns the exact sizes of the simple plans', () => {
    const size = (index: number, direction: DagDirection) => {
      const { width, height } = layoutDag(plans[index]!.nodes, plans[index]!.edges, direction);
      return [width, height];
    };
    expect(size(0, 'right')).toEqual([212, 90]);
    expect(size(0, 'down')).toEqual([212, 90]);
    expect(size(1, 'down')).toEqual([212, 890]);
    expect(size(1, 'right')).toEqual([2356, 90]);
    expect(size(2, 'down')).toEqual([2434, 190]);
  });

  it('runs to the right when no direction is given', () => {
    for (const plan of plans) {
      expect(layoutDag(plan.nodes, plan.edges)).toEqual(layoutDag(plan.nodes, plan.edges, 'right'));
    }
  });
});

describe('DagRenderer directions (PAN-7200)', () => {
  const two = { nodes: waiting(2), edges: [{ from: 'n0', to: 'n1' }] };
  const line = (container: HTMLElement) => container.querySelector('.stroke-muted-foreground path')!.getAttribute('d');

  it('draws the same map as before without the new props', () => {
    const { container } = render(<DagRenderer {...two} />);
    expect(container.querySelector('svg')).toHaveAttribute('viewBox', '0 0 480 90');
    expect(line(container)).toBe('M 194 45 C 238.5 45, 238.5 45, 283 45');
    expect(container.querySelector('text.fill-muted-foreground')).toHaveAttribute('font-size', '10');
  });

  it('draws links from the bottom of a box to the top of the next, with the given text size', () => {
    const { container } = render(<DagRenderer {...two} direction="down" subtitleSize={11} />);
    expect(container.querySelector('svg')).toHaveAttribute('viewBox', '0 0 212 190');
    expect(line(container)).toBe('M 106 72 C 106 93.5, 106 93.5, 106 115');
    expect(container.querySelector('text.fill-muted-foreground')).toHaveAttribute('font-size', '11');
  });
});
