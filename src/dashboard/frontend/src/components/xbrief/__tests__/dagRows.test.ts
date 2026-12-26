import { describe, expect, it } from 'vitest';
import { boxesPerRow, layoutDagRows, ROW_BOX_HEIGHT, type DagLevel, type DagRowsLayout, type DagRowsEdge } from '../dagRows';
import { largePlan } from './dagPlans';

const edge = (from: string, to: string): DagRowsEdge => ({ from, to });
const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

/** The points of a path, sampled along its curves. */
function sample(d: string): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  let at = { x: 0, y: 0 };
  for (const [, kind, body] of d.matchAll(/([MCL])([^MCL]+)/g)) {
    const n = body!.trim().split(/[ ,]+/).map(Number);
    if (kind === 'M') at = { x: n[0]!, y: n[1]! };
    else if (kind === 'L') {
      for (let t = 0; t <= 1; t += 0.1) points.push({ x: at.x + (n[0]! - at.x) * t, y: at.y + (n[1]! - at.y) * t });
      at = { x: n[0]!, y: n[1]! };
    } else {
      const p = [at, { x: n[0]!, y: n[1]! }, { x: n[2]!, y: n[3]! }, { x: n[4]!, y: n[5]! }];
      for (let t = 0; t <= 1; t += 0.05) {
        const u = 1 - t;
        const mix = (k: 'x' | 'y') => u ** 3 * p[0]![k] + 3 * u * u * t * p[1]![k] + 3 * u * t * t * p[2]![k] + t ** 3 * p[3]![k];
        points.push({ x: mix('x'), y: mix('y') });
      }
      at = p[3]!;
    }
  }
  return points;
}

function expectSound(layout: DagRowsLayout<DagRowsEdge>, width: number) {
  for (const box of layout.boxes) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 0.1);
  }
  layout.boxes.forEach((a, i) => layout.boxes.slice(i + 1).forEach((b) => {
    expect(a.y === b.y ? a.x + a.width <= b.x + 0.1 || b.x + b.width <= a.x + 0.1 : Math.abs(a.y - b.y) >= ROW_BOX_HEIGHT, `${a.id} over ${b.id}`).toBe(true);
  }));
  for (const line of layout.lines) {
    for (const point of sample(line.d)) {
      const hit = layout.boxes.find((box) => box.id !== line.edge.from && box.id !== line.edge.to
        && point.x > box.x && point.x < box.x + box.width && point.y > box.y && point.y < box.y + box.height);
      expect(hit?.id, `${line.edge.from}->${line.edge.to}`).toBeUndefined();
    }
  }
}

const large = largePlan();
const cases: Array<{ name: string; levels: DagLevel[]; edges: DagRowsEdge[] }> = [
  { name: 'one box', levels: [{ ids: ['a'] }], edges: [] },
  { name: 'a chain of nine', levels: names('n', 9).map((id) => ({ ids: [id] })), edges: names('n', 8).map((id, i) => edge(id, `n${i + 1}`)) },
  { name: 'one blocker of twelve', levels: [{ ids: ['a'] }, { ids: names('b', 12) }], edges: names('b', 12).map((id) => edge('a', id)) },
  {
    name: 'a band between blockers and dependents',
    levels: [{ ids: ['a', 'b'] }, { ids: ['f', 'm0', 'm1', 'm2'], group: 'z', pinned: true }, { ids: ['c', 'd'] }],
    edges: [edge('a', 'f'), edge('b', 'f'), edge('f', 'c'), edge('f', 'd'), edge('a', 'd')],
  },
  { name: '56 items with 120 links', levels: large.levels.map((ids) => ({ ids })), edges: large.edges },
];

describe('layoutDagRows', () => {
  for (const width of [340, 720, 1180]) {
    for (const { name, levels, edges } of cases) {
      it(`${name} fits ${width}px, without overlap and with no line through a box`, () => {
        const layout = layoutDagRows(levels, edges, width);
        expect(layout.boxes).toHaveLength(levels.flatMap((level) => level.ids).length);
        expect(layout.lines).toHaveLength(edges.length);
        expectSound(layout, width);
      });
    }
  }

  it('wraps a level to the width and keeps levels from top to bottom', () => {
    expect([boxesPerRow(340), boxesPerRow(720), boxesPerRow(1180)]).toEqual([1, 2, 4]);
    const layout = layoutDagRows([{ ids: ['a'] }, { ids: names('b', 5) }, { ids: ['c'] }], [], 720);
    const y = (id: string) => layout.boxes.find((box) => box.id === id)!.y;
    expect(new Set(names('b', 5).map(y)).size).toBe(3);
    expect(Math.max(...names('b', 5).map(y))).toBeLessThan(y('c'));
    expect(y('a')).toBeLessThan(y('b0'));
  });

  it('puts one group box around all rows of its levels, and none around the others', () => {
    const layout = layoutDagRows([{ ids: ['a'] }, { ids: ['b', 'c', 'd'], group: 'g' }, { ids: ['e'], group: 'g' }, { ids: ['f'] }], [], 720);
    expect(layout.groups).toHaveLength(1);
    const [group] = layout.groups;
    const inside = (id: string) => { const box = layout.boxes.find((b) => b.id === id)!; return box.y > group!.y && box.y + box.height < group!.y + group!.height; };
    expect(['a', 'b', 'c', 'd', 'e', 'f'].filter(inside)).toEqual(['b', 'c', 'd', 'e']);
  });

  it('keeps the order of a pinned level and ignores an edge to an unknown or higher box', () => {
    const layout = layoutDagRows([{ ids: ['a'] }, { ids: ['x', 'y', 'z'], pinned: true, group: 'g' }], [edge('a', 'z'), edge('z', 'a'), edge('a', 'nope')], 1180);
    const xs = ['x', 'y', 'z'].map((id) => layout.boxes.find((box) => box.id === id)!.x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(layout.lines).toHaveLength(1);
  });

  it('ends a line to a group at the top of the group, past wrapped rows and without a crossing', () => {
    const layout = layoutDagRows([{ ids: ['p', 'q', 'r'] }, { ids: ['a', 'b'], group: 'epic' }], [edge('p', 'epic'), edge('a', 'nope')], 720);
    expect(layout.lines).toHaveLength(1);
    expect(layout.lines[0]!.d.endsWith(`,${layout.groups[0]!.y - 3}`)).toBe(true);
    expectSound(layout, 720);
  });

  it('keeps every box readable when many lines pass a row', () => {
    const many = names('b', 16);
    const layout = layoutDagRows([{ ids: ['a'] }, { ids: many }], many.map((id) => edge('a', id)), 340);
    expect(Math.min(...layout.boxes.map((box) => box.width))).toBeGreaterThan(180);
    expectSound(layout, 340);
  });

  it('starts a line that leaves a group at the bottom of the group', () => {
    const layout = layoutDagRows([{ ids: ['a', 'b', 'c'], group: 'epic' }, { ids: ['d'] }], [edge('epic', 'd')], 720);
    const [group] = layout.groups;
    expect(layout.lines[0]!.d).toMatch(new RegExp(`^M[\\d.]+,${group!.y + group!.height}C`));
    expectSound(layout, 720);
  });

  it('returns nothing for no levels', () => {
    expect(layoutDagRows([], [], 500)).toEqual({ boxes: [], lines: [], groups: [], height: 0 });
  });
});
