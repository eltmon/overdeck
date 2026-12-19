import { describe, expect, it } from 'vitest';
import type { TimelapseEvent } from '../core/schema.js';
import { Timeline, milestonesCrossed } from '../core/timeline.js';

const EVENTS: TimelapseEvent[] = [
  { t: 100, path: 'README.md', action: 'A', author: 'Ada', commit: 'c1' },
  { t: 100, path: 'src/a.ts', action: 'A', author: 'Ada', commit: 'c1' },
  { t: 200, path: 'src/b.ts', action: 'A', author: 'Grace', commit: 'c2' },
  { t: 300, path: 'src/a.ts', action: 'M', author: 'Grace', commit: 'c3' },
  { t: 400, path: 'src/b.ts', action: 'D', author: 'Ada', commit: 'c4' },
  { t: 500, path: 'src/b.ts', action: 'A', author: 'Ada', commit: 'c5' },
  { t: 600, path: 'docs/x.md', action: 'A', commit: 'c6' },
];

function snapshot(timeline: Timeline): Record<string, unknown> {
  return Object.fromEntries([...timeline.alive].map(([path, state]) => [path, { ...state }]));
}

describe('Timeline', () => {
  it('gives the same alive map from seek(t) whatever the prior cursor, equal to forward applyUntil(t)', () => {
    for (const t of [100, 250, 400, 450, 600]) {
      const fromStart = new Timeline(EVENTS);
      fromStart.seek(0);
      fromStart.seek(t);
      const fromEnd = new Timeline(EVENTS);
      fromEnd.seek(fromEnd.endT);
      fromEnd.seek(t);
      const forward = new Timeline(EVENTS);
      for (const step of [50, 150, 250, 350, 450, 550, 650]) if (step <= t) forward.applyUntil(step);
      forward.applyUntil(t);
      expect(snapshot(fromEnd)).toEqual(snapshot(fromStart));
      expect(snapshot(forward)).toEqual(snapshot(fromStart));
    }
  });

  it('removes deleted files and re-adds them later', () => {
    const timeline = new Timeline(EVENTS);
    timeline.seek(450);
    expect(timeline.alive.has('src/b.ts')).toBe(false);
    timeline.seek(500);
    expect(timeline.alive.get('src/b.ts')).toEqual({ addedT: 500, lastTouchedT: 500, lastCommit: 'c5', lastAuthor: 'Ada' });
  });

  it('tracks file state and reports net changes per apply', () => {
    const timeline = new Timeline(EVENTS);
    expect(timeline.applyUntil(100)).toEqual({ added: ['README.md', 'src/a.ts'], removed: [], touched: [] });
    expect(timeline.applyUntil(300)).toEqual({ added: ['src/b.ts'], removed: [], touched: ['src/a.ts'] });
    expect(timeline.alive.get('src/a.ts')).toEqual({ addedT: 100, lastTouchedT: 300, lastCommit: 'c3', lastAuthor: 'Grace' });
    // A delete and re-add of the same path inside one apply is a touch, not a remove.
    expect(timeline.applyUntil(500)).toEqual({ added: [], removed: [], touched: ['src/b.ts'] });
    expect(timeline.applyUntil(600)).toEqual({ added: ['docs/x.md'], removed: [], touched: [] });
    expect(timeline.alive.get('docs/x.md')).toEqual({ addedT: 600, lastTouchedT: 600, lastCommit: 'c6' });
  });

  it('exposes firstT, endT, cursor and nextEventT', () => {
    const timeline = new Timeline(EVENTS);
    expect([timeline.firstT, timeline.endT, timeline.cursor, timeline.nextEventT]).toEqual([100, 600, 0, 100]);
    timeline.applyUntil(250);
    expect([timeline.cursor, timeline.nextEventT, timeline.t]).toEqual([3, 300, 250]);
    timeline.applyUntil(1_000);
    expect(timeline.nextEventT).toBe(Number.POSITIVE_INFINITY);
  });

  it('applies the D23 tolerance rules without throwing', () => {
    const timeline = new Timeline([
      { t: 1, path: 'a', action: 'A' },
      { t: 2, path: 'a', action: 'A' }, // A on an alive path acts as M
      { t: 3, path: 'b', action: 'M' }, // M on a missing path acts as A
      { t: 4, path: 'c', action: 'D' }, // D on a missing path is ignored
    ]);
    expect(() => timeline.seek(4)).not.toThrow();
    expect(timeline.alive.get('a')).toEqual({ addedT: 1, lastTouchedT: 2 });
    expect(timeline.alive.get('b')).toEqual({ addedT: 3, lastTouchedT: 3 });
    expect(timeline.alive.has('c')).toBe(false);
    const fresh = new Timeline(timeline.events);
    expect(fresh.applyUntil(4)).toEqual({ added: ['a', 'b'], removed: [], touched: [] });
  });

  it('merges older appended events in sorted order and rebuilds', () => {
    const timeline = new Timeline(EVENTS);
    timeline.seek(600);
    const result = timeline.append([
      { t: 650, path: 'late.ts', action: 'A' },
      { t: 150, path: 'early.ts', action: 'A' },
      { t: 300, path: 'tie.ts', action: 'A' },
    ]);
    expect(result).toEqual({ rebuilt: true });
    const ts = timeline.events.map((e) => e.t);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(timeline.events.map((e) => e.path).slice(2, 6)).toEqual(['early.ts', 'src/b.ts', 'src/a.ts', 'tie.ts']);
    expect(timeline.alive.has('early.ts')).toBe(true);
    expect(timeline.alive.has('late.ts')).toBe(false);
    expect(timeline.endT).toBe(650);
  });

  it('appends newer events without a rebuild', () => {
    const timeline = new Timeline(EVENTS);
    timeline.seek(600);
    expect(timeline.append([{ t: 700, path: 'new.ts', action: 'A' }])).toEqual({ rebuilt: false });
    expect(timeline.endT).toBe(700);
    expect(timeline.applyUntil(700)).toEqual({ added: ['new.ts'], removed: [], touched: [] });
  });

  it('rebuilds when appended events are at the current time', () => {
    const timeline = new Timeline(EVENTS);
    timeline.seek(600);
    const result = timeline.append([{ t: 600, path: 'same.ts', action: 'A' }]);
    expect(result).toEqual({ rebuilt: true });
    expect(timeline.alive.has('same.ts')).toBe(true);
  });

  it('keeps the fast path before anything is applied', () => {
    const timeline = new Timeline(EVENTS);
    expect(timeline.append([{ t: 600, path: 'n.ts', action: 'A' }])).toEqual({ rebuilt: false });
  });
});

describe('milestonesCrossed', () => {
  it('returns milestones with prevT < t <= t1', () => {
    const milestones = [
      { t: 100, label: 'a' },
      { t: 200, label: 'b' },
      { t: 300, label: 'c' },
    ];
    expect(milestonesCrossed(100, 300, milestones).map((m) => m.label)).toEqual(['b', 'c']);
    expect(milestonesCrossed(99, 100, milestones).map((m) => m.label)).toEqual(['a']);
    expect(milestonesCrossed(300, 400, milestones)).toEqual([]);
  });
});
