import { describe, expect, it } from 'vitest';
import { buildGrid, hitTest } from '../core/hit-test.js';

describe('hitTest', () => {
  const positions = new Float32Array([0, 0, 10, 0, 10.5, 0.5, -20, -20, 100, 100]);
  const grid = buildGrid(positions, 4);

  it('returns the nearest point within the radius', () => {
    expect(hitTest(grid, 10.4, 0.4, 2)).toBe(2);
    expect(hitTest(grid, 9.8, 0.1, 2)).toBe(1);
    expect(hitTest(grid, -19, -19, 2)).toBe(3);
    expect(hitTest(grid, 0.5, 0.5, 1)).toBe(0);
  });

  it('returns -1 when no point lies within the radius', () => {
    expect(hitTest(grid, 50, 50, 5)).toBe(-1);
    expect(hitTest(grid, 3, 0, 2)).toBe(-1);
  });

  it('finds points across cell borders and skips excluded points', () => {
    expect(hitTest(grid, 97.5, 100, 3)).toBe(4);
    const filtered = buildGrid(positions, 4, (i) => i !== 2);
    expect(hitTest(filtered, 10.4, 0.4, 2)).toBe(1);
  });
});
