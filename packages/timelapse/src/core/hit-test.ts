/**
 * Spatial-grid hit testing for points in world space.
 */

export interface HitGrid {
  cellSize: number;
  positions: ArrayLike<number>;
  cells: Map<number, number[]>;
}

// Cell coordinates are packed into one number; world layouts stay far inside ±2^20 cells.
const OFFSET = 1 << 20;
function cellKey(cx: number, cy: number): number {
  return (cx + OFFSET) * (OFFSET * 2) + (cy + OFFSET);
}

/**
 * Indexes points given as x, y pairs. `include(i)` (default: every point)
 * skips points such as dead slots.
 */
export function buildGrid(positions: ArrayLike<number>, cellSize: number, include: (index: number) => boolean = () => true): HitGrid {
  const cells = new Map<number, number[]>();
  const count = Math.floor(positions.length / 2);
  for (let i = 0; i < count; i++) {
    if (!include(i)) continue;
    const key = cellKey(Math.floor(positions[i * 2] / cellSize), Math.floor(positions[i * 2 + 1] / cellSize));
    const cell = cells.get(key);
    if (cell) cell.push(i);
    else cells.set(key, [i]);
  }
  return { cellSize, positions, cells };
}

/** The index of the nearest point within `radius` of (x, y), or -1. */
export function hitTest(grid: HitGrid, x: number, y: number, radius: number): number {
  const { cellSize, positions, cells } = grid;
  const minCx = Math.floor((x - radius) / cellSize);
  const maxCx = Math.floor((x + radius) / cellSize);
  const minCy = Math.floor((y - radius) / cellSize);
  const maxCy = Math.floor((y + radius) / cellSize);
  let best = -1;
  let bestD2 = radius * radius;
  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cy = minCy; cy <= maxCy; cy++) {
      const cell = cells.get(cellKey(cx, cy));
      if (!cell) continue;
      for (const i of cell) {
        const dx = positions[i * 2] - x;
        const dy = positions[i * 2 + 1] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 <= bestD2 && (best === -1 || d2 < bestD2 || i < best)) {
          best = i;
          bestD2 = d2;
        }
      }
    }
  }
  return best;
}
