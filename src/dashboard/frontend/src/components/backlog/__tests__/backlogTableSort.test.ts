import { describe, expect, it } from 'vitest';
import type { SequenceNode } from '../BacklogDAG';
import {
  DEFAULT_BACKLOG_SORT,
  firstDirection,
  nextSort,
  parseBacklogSort,
  readinessTier,
  sortBacklogNodes,
  sortPresetOf,
} from '../backlogTableSort';

function node(overrides: Partial<SequenceNode> = {}): SequenceNode {
  return {
    issueId: 'PAN-1',
    rank: 1,
    size: 'M',
    importance: 'medium',
    score: 0,
    condition: 'ok',
    dependsOn: [],
    why: 'because',
    gate: 'auto',
    planning: 'planned',
    inPipeline: false,
    ...overrides,
  };
}

describe('DEFAULT_BACKLOG_SORT', () => {
  it('is rank ascending', () => {
    expect(DEFAULT_BACKLOG_SORT).toEqual({ key: 'rank', direction: 'asc' });
  });
});

describe('readinessTier', () => {
  it('is 0 when ready and planned', () => {
    expect(readinessTier({ state: { ready: true, planned: true } as SequenceNode['state'] })).toBe(0);
  });

  it('is 1 when planned only', () => {
    expect(readinessTier({ state: { ready: false, planned: true } as SequenceNode['state'] })).toBe(1);
  });

  it('is 2 when parked (neither ready nor planned)', () => {
    expect(readinessTier({ state: { ready: false, planned: false, parked: true } as SequenceNode['state'] })).toBe(2);
  });

  it('is 2 when state is missing', () => {
    expect(readinessTier({ state: undefined })).toBe(2);
  });
});

describe('firstDirection', () => {
  it('is desc for score', () => {
    expect(firstDirection('score')).toBe('desc');
  });

  it('is asc for every other key', () => {
    const keys: Array<Exclude<Parameters<typeof firstDirection>[0], 'score'>> = [
      'rank',
      'issue',
      'why',
      'size',
      'condition',
      'gate',
      'ready',
    ];
    for (const key of keys) {
      expect(firstDirection(key)).toBe('asc');
    }
  });
});

describe('nextSort', () => {
  it('switches to a new key with its first direction', () => {
    expect(nextSort({ key: 'rank', direction: 'asc' }, 'score')).toEqual({ key: 'score', direction: 'desc' });
  });

  it('flips direction on the active key', () => {
    expect(nextSort({ key: 'score', direction: 'desc' }, 'score')).toEqual({ key: 'score', direction: 'asc' });
    expect(nextSort({ key: 'rank', direction: 'asc' }, 'rank')).toEqual({ key: 'rank', direction: 'desc' });
  });
});

describe('sortBacklogNodes', () => {
  it('does not mutate the input array and returns a new array', () => {
    const nodes = [node({ issueId: 'PAN-2', rank: 2 }), node({ issueId: 'PAN-1', rank: 1 })];
    const original = [...nodes];
    const sorted = sortBacklogNodes(nodes, { key: 'rank', direction: 'asc' });
    expect(sorted).not.toBe(nodes);
    expect(nodes).toEqual(original);
  });

  it('sorts ready ascending: ready tier, then planned tier, then the rest, each by ascending rank', () => {
    const ready = node({ issueId: 'PAN-R', rank: 5, state: { ready: true, planned: false } as SequenceNode['state'] });
    const plannedA = node({ issueId: 'PAN-PA', rank: 3, state: { ready: false, planned: true } as SequenceNode['state'] });
    const plannedB = node({ issueId: 'PAN-PB', rank: 1, state: { ready: false, planned: true } as SequenceNode['state'] });
    const restA = node({ issueId: 'PAN-X', rank: 4, state: { ready: false, planned: false } as SequenceNode['state'] });
    const restB = node({ issueId: 'PAN-Y', rank: 2, state: { ready: false, planned: false } as SequenceNode['state'] });

    const sorted = sortBacklogNodes([restA, plannedA, ready, restB, plannedB], { key: 'ready', direction: 'asc' });
    expect(sorted.map((n) => n.issueId)).toEqual(['PAN-R', 'PAN-PB', 'PAN-PA', 'PAN-Y', 'PAN-X']);
  });

  it('sorts ready descending by reversing tiers while ties still sort by ascending rank', () => {
    const ready = node({ issueId: 'PAN-R', rank: 5, state: { ready: true, planned: false } as SequenceNode['state'] });
    const plannedA = node({ issueId: 'PAN-PA', rank: 3, state: { ready: false, planned: true } as SequenceNode['state'] });
    const plannedB = node({ issueId: 'PAN-PB', rank: 1, state: { ready: false, planned: true } as SequenceNode['state'] });
    const restA = node({ issueId: 'PAN-X', rank: 4, state: { ready: false, planned: false } as SequenceNode['state'] });
    const restB = node({ issueId: 'PAN-Y', rank: 2, state: { ready: false, planned: false } as SequenceNode['state'] });

    const sorted = sortBacklogNodes([restA, plannedA, ready, restB, plannedB], { key: 'ready', direction: 'desc' });
    expect(sorted.map((n) => n.issueId)).toEqual(['PAN-Y', 'PAN-X', 'PAN-PB', 'PAN-PA', 'PAN-R']);
  });

  it('sorts issue numerically so PAN-99 comes before PAN-100', () => {
    const sorted = sortBacklogNodes(
      [node({ issueId: 'PAN-100', rank: 1 }), node({ issueId: 'PAN-99', rank: 2 })],
      { key: 'issue', direction: 'asc' },
    );
    expect(sorted.map((n) => n.issueId)).toEqual(['PAN-99', 'PAN-100']);
  });

  it('sorts size XS, S, M, L, XL then unknown', () => {
    const sorted = sortBacklogNodes(
      [
        node({ issueId: 'A', size: 'unknown', rank: 1 }),
        node({ issueId: 'B', size: 'XL', rank: 2 }),
        node({ issueId: 'C', size: 'XS', rank: 3 }),
        node({ issueId: 'D', size: 'M', rank: 4 }),
        node({ issueId: 'E', size: 'L', rank: 5 }),
        node({ issueId: 'F', size: 'S', rank: 6 }),
      ],
      { key: 'size', direction: 'asc' },
    );
    expect(sorted.map((n) => n.issueId)).toEqual(['C', 'F', 'D', 'E', 'B', 'A']);
  });

  it('sorts condition ok, needs-refinement, stale then unknown', () => {
    const sorted = sortBacklogNodes(
      [
        node({ issueId: 'A', condition: 'unknown', rank: 1 }),
        node({ issueId: 'B', condition: 'stale', rank: 2 }),
        node({ issueId: 'C', condition: 'ok', rank: 3 }),
        node({ issueId: 'D', condition: 'needs-refinement', rank: 4 }),
      ],
      { key: 'condition', direction: 'asc' },
    );
    expect(sorted.map((n) => n.issueId)).toEqual(['C', 'D', 'B', 'A']);
  });

  it('sorts gate promote/ready, auto, unknown, then vetoed/blocked', () => {
    const sorted = sortBacklogNodes(
      [
        node({ issueId: 'A', gate: 'blocked', rank: 1 }),
        node({ issueId: 'B', gate: 'auto', rank: 2 }),
        node({ issueId: 'C', gate: 'ready', rank: 3 }),
        node({ issueId: 'D', gate: 'something-else', rank: 4 }),
        node({ issueId: 'E', gate: 'vetoed', rank: 5 }),
        node({ issueId: 'F', gate: 'promote', rank: 6 }),
      ],
      { key: 'gate', direction: 'asc' },
    );
    expect(sorted.map((n) => n.issueId)).toEqual(['C', 'F', 'B', 'D', 'A', 'E']);
  });

  it('sorts rank and score numerically', () => {
    const byRank = sortBacklogNodes(
      [node({ issueId: 'A', rank: 3 }), node({ issueId: 'B', rank: 1 }), node({ issueId: 'C', rank: 2 })],
      { key: 'rank', direction: 'asc' },
    );
    expect(byRank.map((n) => n.issueId)).toEqual(['B', 'C', 'A']);

    const byScore = sortBacklogNodes(
      [node({ issueId: 'A', score: 1, rank: 1 }), node({ issueId: 'B', score: 3, rank: 2 }), node({ issueId: 'C', score: 2, rank: 3 })],
      { key: 'score', direction: 'desc' },
    );
    expect(byScore.map((n) => n.issueId)).toEqual(['B', 'C', 'A']);
  });

  it('sorts why case-insensitively', () => {
    const sorted = sortBacklogNodes(
      [node({ issueId: 'A', why: 'Zebra', rank: 1 }), node({ issueId: 'B', why: 'apple', rank: 2 })],
      { key: 'why', direction: 'asc' },
    );
    expect(sorted.map((n) => n.issueId)).toEqual(['B', 'A']);
  });

  it('breaks ties by ascending rank regardless of direction', () => {
    const a = node({ issueId: 'A', rank: 2, score: 5 });
    const b = node({ issueId: 'B', rank: 1, score: 5 });
    const asc = sortBacklogNodes([a, b], { key: 'score', direction: 'asc' });
    expect(asc.map((n) => n.issueId)).toEqual(['B', 'A']);
    const desc = sortBacklogNodes([a, b], { key: 'score', direction: 'desc' });
    expect(desc.map((n) => n.issueId)).toEqual(['B', 'A']);
  });
});

describe('sortBacklogNodes — unranked rows (PAN-6981, D-4)', () => {
  function fixture(): SequenceNode[] {
    return [
      node({ issueId: 'PAN-10', rank: 1, score: 10 }),
      node({ issueId: 'PAN-20', rank: 2, score: 20 }),
      node({ issueId: 'PAN-30', rank: 0, score: 5, unranked: true }),
      node({ issueId: 'PAN-5', rank: 0, score: 50, unranked: true }),
    ];
  }

  it('interleaves unranked rows with ranked ones under issue sort', () => {
    expect(sortBacklogNodes(fixture(), { key: 'issue', direction: 'desc' }).map((n) => n.issueId))
      .toEqual(['PAN-30', 'PAN-20', 'PAN-10', 'PAN-5']);
    expect(sortBacklogNodes(fixture(), { key: 'issue', direction: 'asc' }).map((n) => n.issueId))
      .toEqual(['PAN-5', 'PAN-10', 'PAN-20', 'PAN-30']);
  });

  it('puts unranked rows after ranked ones, newest first, under rank and score in both directions', () => {
    expect(sortBacklogNodes(fixture(), { key: 'rank', direction: 'asc' }).map((n) => n.issueId))
      .toEqual(['PAN-10', 'PAN-20', 'PAN-30', 'PAN-5']);
    expect(sortBacklogNodes(fixture(), { key: 'score', direction: 'asc' }).map((n) => n.issueId).slice(-2))
      .toEqual(['PAN-30', 'PAN-5']);
    expect(sortBacklogNodes(fixture(), { key: 'score', direction: 'desc' }).map((n) => n.issueId).slice(-2))
      .toEqual(['PAN-30', 'PAN-5']);
  });

  it('orders by title, falling back to the issue id when a title is missing', () => {
    const rows = [
      node({ issueId: 'PAN-1', title: 'Banana' }),
      node({ issueId: 'PAN-2' }),
      node({ issueId: 'PAN-3', title: 'apple' }),
    ];
    expect(sortBacklogNodes(rows, { key: 'title', direction: 'asc' }).map((n) => n.issueId))
      .toEqual(['PAN-3', 'PAN-1', 'PAN-2']);
  });
});

describe('sortPresetOf', () => {
  it('matches a known preset exactly', () => {
    expect(sortPresetOf({ key: 'issue', direction: 'desc' })).toBe('newest');
  });

  it('returns null for a sort only a column header can set', () => {
    expect(sortPresetOf({ key: 'condition', direction: 'asc' })).toBeNull();
  });
});

describe('parseBacklogSort', () => {
  it('accepts a valid stored sort', () => {
    expect(parseBacklogSort({ key: 'issue', direction: 'desc' })).toEqual({ key: 'issue', direction: 'desc' });
  });

  it('rejects an unknown key, a string, and null', () => {
    expect(parseBacklogSort({ key: 'bogus', direction: 'asc' })).toBeNull();
    expect(parseBacklogSort('x')).toBeNull();
    expect(parseBacklogSort(null)).toBeNull();
  });
});
