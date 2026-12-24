/** Plans for the tests of both map layouts (PAN-7200). */
import type { DagEdge, DagNode } from '../DagRenderer';

/** `count` items that wait, with the ids n0, n1, ... */
export const waiting = (count: number, prefix = 'n'): DagNode[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}`, title: `Step ${i}`, status: 'waiting' }));

/** 56 items in 11 ranks with 120 links, the size of the largest real plan (PAN-6944). */
export function largePlan(): { nodes: DagNode[]; edges: DagEdge[]; levels: string[][] } {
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
  return { nodes: all, edges: links, levels: ranks.map((rank) => rank.map((node) => node.id)) };
}
