import { describe, expect, it } from 'vitest';
import { LABEL_CAP, LABEL_MIN_RADIUS_PX, placeLabels, type LabelCandidate } from '../core/labels.js';

const stage = { width: 1000, height: 800 };
/** 6 px per character, like a narrow 12 px font. */
const measure = (text: string): number => text.length * 6;
const none = new Set<string>();

function candidate(path: string, x: number, y: number, radiusPx: number): LabelCandidate {
  return { path, text: path.slice(path.lastIndexOf('/') + 1), x, y, radiusPx };
}

describe('placeLabels (PAN-6688 D35)', () => {
  it('ranks by on-screen radius and caps at LABEL_CAP', () => {
    // A grid with room for every label; radius grows with the index.
    const candidates: LabelCandidate[] = [];
    for (let i = 0; i < 40; i++) candidates.push(candidate(`dir${String(i).padStart(2, '0')}`, 40 + (i % 5) * 180, 40 + Math.floor(i / 5) * 90, 30 + i));
    const placed = placeLabels(candidates, none, measure, stage);
    expect(placed).toHaveLength(LABEL_CAP);
    expect(placed.map((label) => label.path)).toEqual(
      candidates
        .slice()
        .sort((a, b) => b.radiusPx - a.radiusPx)
        .slice(0, LABEL_CAP)
        .map((c) => c.path),
    );
    expect(placed[0].width).toBe(measure('dir39'));
  });

  it('never places a candidate under LABEL_MIN_RADIUS_PX', () => {
    const placed = placeLabels([candidate('small', 100, 100, LABEL_MIN_RADIUS_PX - 0.01), candidate('big', 400, 100, LABEL_MIN_RADIUS_PX)], none, measure, stage);
    expect(placed.map((label) => label.path)).toEqual(['big']);
  });

  it('keeps the larger of two overlapping labels', () => {
    const placed = placeLabels([candidate('a/small', 100, 100, 40), candidate('b/large', 110, 104, 80)], none, measure, stage);
    expect(placed.map((label) => label.path)).toEqual(['b/large']);
  });

  it('breaks radius ties by path', () => {
    const placed = placeLabels([candidate('b', 100, 100, 50), candidate('a', 105, 100, 50)], none, measure, stage);
    expect(placed.map((label) => label.path)).toEqual(['a']);
  });

  it('keeps a previously placed label over a larger new candidate it overlaps', () => {
    const placed = placeLabels([candidate('a/small', 100, 100, 40), candidate('b/large', 110, 104, 80)], new Set(['a/small']), measure, stage);
    expect(placed.map((label) => label.path)).toEqual(['a/small']);
  });

  it('drops a label whose rect would leave the stage', () => {
    const placed = placeLabels(
      [
        candidate('right-edge', stage.width - 20, 300, 60),
        candidate('top-edge', 300, 2, 60),
        candidate('bottom-edge', 500, stage.height - 4, 60),
        candidate('left-edge', -10, 300, 60),
        candidate('inside', 600, 400, 60),
      ],
      none,
      measure,
      stage,
    );
    expect(placed.map((label) => label.path)).toEqual(['inside']);
  });
});
