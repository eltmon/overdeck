import { describe, expect, it } from 'vitest';
import type { PipelineState, SequenceNode } from '../../sequence';
import type { PickupStage } from '../../pickupStatus';
import {
  PICKUP_ORDER,
  BACKLOG_ORDERS,
  buildBacklogRows,
  compareSortable,
  groupCounts,
  matchesFilter,
  nextIssueSort,
  regionItems,
  willNotStartCount,
  type BacklogRow,
  type BuildBacklogRowsInput,
  type IssueSortKey,
  type SortableRow,
} from '../backlogRows';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const noMoments = (issueId: string) => ({ issueId, stateSince: null, openSince: null });

const PICKABLE: PipelineState = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, gate: 'auto',
};

function node(issueId: string, rank: number, state: Partial<PipelineState> = {}, extra: Partial<SequenceNode> = {}): SequenceNode {
  return {
    issueId, title: `Title ${issueId}`, rank, size: 'M', importance: 'medium', score: 0, condition: '',
    dependsOn: [], why: `why ${issueId}`, gate: 'auto', planning: '', inPipeline: false,
    state: { ...PICKABLE, ...state }, ...extra,
  };
}

function build(nodes: SequenceNode[], over: Partial<BuildBacklogRowsInput> = {}): BacklogRow[] {
  return buildBacklogRows({
    nodes,
    belongs: (id) => id.startsWith('PAN-'),
    exclude: new Set(),
    stageOf: () => 'open',
    momentsOf: noMoments,
    wordsOf: (_issueId, listed) => ({ text: listed === 'planned' ? 'Planned, not started' : listed === 'parked' ? 'Parked' : 'Not started' }),
    autoPickupBacklog: false,
    activeBook: null,
    ...over,
  });
}

describe('buildBacklogRows', () => {
  it('keeps only this project, drops lane, picked-up and finished issues, and orders Starts next promote first', () => {
    const stages: Record<string, PickupStage> = { 'PAN-5': 'picked-up', 'PAN-6': 'finished' };
    const rows = build(
      [
        node('PAN-3', 2),
        node('PAN-1', 1),
        node('PAN-9', 5, { gate: 'promote' }),
        node('PAN-4', 2),
        node('MIN-1', 0),
        node('PAN-5', 0),
        node('PAN-6', 0),
        node('PAN-7', 0),
        node('PAN-8', 0, { planned: false }),
        node('PAN-10', 9, {}, { state: undefined }),
      ],
      { exclude: new Set(['PAN-7']), stageOf: (id) => stages[id] ?? 'open' },
    );
    expect(rows.map((r) => r.issueId)).toEqual(['PAN-9', 'PAN-1', 'PAN-3', 'PAN-4', 'PAN-8']);
    expect(rows.slice(0, 4).map((r) => r.status.rest)).toEqual([
      ': first in line', ': number 2 in line', ': number 3 in line', ': number 4 in line',
    ]);
    expect(rows[4]?.group).toBe('needsPlan');
  });

  it('orders by group, then rank, then issue number', () => {
    const rows = build([
      node('PAN-20', 1, { parked: true }),
      node('PAN-21', 3, { released: false }),
      node('PAN-22', 1, { released: false }),
      node('PAN-23', 2),
    ]);
    expect(rows.map((r) => [r.issueId, r.group])).toEqual([
      ['PAN-23', 'next'], ['PAN-22', 'notReleased'], ['PAN-21', 'notReleased'], ['PAN-20', 'held'],
    ]);
  });

  it('uses the active book name for Queued and the fallback title', () => {
    const rows = build(
      [node('PAN-30', 1, { planned: false }, { title: undefined })],
      { activeBook: { name: 'December intake', issues: new Set(['PAN-30']) }, titleOf: () => 'From the issue list' },
    );
    expect(rows[0]?.group).toBe('queued');
    expect(rows[0]?.status.rest).toBe(': in order book December intake');
    expect(rows[0]?.title).toBe('From the issue list');
  });

  it('falls back to the issue id as the title and carries the moments it is sorted by', () => {
    const moments = { issueId: 'PAN-31', stateSince: NOW, openSince: NOW - 1 };
    const rows = build([node('PAN-31', 1, {}, { title: undefined })], { momentsOf: () => moments });
    expect(rows[0]?.title).toBe('PAN-31');
    expect(rows[0]?.moments).toBe(moments);
  });
});

describe('matchesFilter', () => {
  it('matches the whole text, every word in any order, and ignores case', () => {
    expect(matchesFilter('PAN-1', 'Zone lock reader', 'zone reader')).toBe(true);
    expect(matchesFilter('PAN-1', 'Reader for the zone', 'ZONE READER')).toBe(true);
    expect(matchesFilter('PAN-2', 'Zone lock', 'zone reader')).toBe(false);
    expect(matchesFilter('PAN-12', 'Anything', 'pan-12')).toBe(true);
    expect(matchesFilter('PAN-12', 'Anything', '   ')).toBe(true);
  });
});

describe('nextIssueSort', () => {
  it('flips the active column and sorts a new column ascending', () => {
    expect(nextIssueSort(PICKUP_ORDER, 'rank')).toEqual({ key: 'rank', desc: true });
    expect(nextIssueSort({ key: 'rank', desc: true }, 'title')).toEqual({ key: 'title', desc: false });
  });
});

describe('compareSortable', () => {
  const base: SortableRow = { number: 0, title: '', rank: null, statusOrder: 0, headline: '', sizeOrder: 5, moments: noMoments(''), score: null };
  const a: SortableRow = { ...base, number: 1, title: 'alpha', rank: 1, statusOrder: 0, headline: 'Starts next', sizeOrder: 0, moments: { issueId: 'PAN-1', stateSince: NOW - 9000, openSince: NOW - 1000 }, score: 10 };
  const b: SortableRow = { ...base, number: 2, title: 'Beta', rank: 2, statusOrder: 3, headline: 'Not released', sizeOrder: 4, moments: { issueId: 'PAN-2', stateSince: NOW - 2000, openSince: NOW - 5000 }, score: 90 };
  const empty: SortableRow = { ...base, number: 3, title: 'gamma', statusOrder: 1, headline: 'Queued' };

  const sorted = (key: IssueSortKey, desc: boolean) =>
    [empty, b, a].sort((x, y) => compareSortable(x, y, { key, desc })).map((r) => r.number);

  it.each(['rank', 'size', 'age', 'score'] as const)('%s sorts with missing values last in both directions', (key) => {
    expect(sorted(key, false)).toEqual([1, 2, 3]);
    expect(sorted(key, true)).toEqual([2, 1, 3]);
  });

  it('id sorts by issue number', () => {
    expect(sorted('id', false)).toEqual([1, 2, 3]);
    expect(sorted('id', true)).toEqual([3, 2, 1]);
  });

  it('title sorts ignoring case', () => {
    expect(sorted('title', false)).toEqual([1, 2, 3]);
    expect(sorted('title', true)).toEqual([3, 2, 1]);
  });

  it('status sorts by group order', () => {
    expect(sorted('status', false)).toEqual([1, 3, 2]);
    expect(sorted('status', true)).toEqual([2, 3, 1]);
  });

  it.each([
    ['Longest in this state', [1, 2, 3]],
    ['Open the longest', [2, 1, 3]],
    ['Newest first', [3, 2, 1]],
  ])('the menu has the order "%s" (PAN-7616)', (label, numbers) => {
    const { sort } = BACKLOG_ORDERS.find((order) => order.label === label)!;
    expect([empty, b, a].sort((x, y) => compareSortable(x, y, sort)).map((r) => r.number)).toEqual(numbers);
  });

  it('two issues without a known time: the newer one first, whatever their rank', () => {
    const [x, y] = [{ ...base, number: 4, rank: 1, moments: noMoments('PAN-4') }, { ...base, number: 9, rank: 2, moments: noMoments('PAN-9') }];
    for (const key of ['inState', 'age'] as const) expect(compareSortable(x, y, { key, desc: key === 'age' })).toBeGreaterThan(0);
  });

  it('ties go by rank, then issue number', () => {
    const x: SortableRow = { ...base, number: 9, rank: 1 };
    const y: SortableRow = { ...base, number: 4, rank: 1 };
    const z: SortableRow = { ...base, number: 2, rank: 3 };
    expect([z, x, y].sort((p, q) => compareSortable(p, q, { key: 'title', desc: false })).map((r) => r.number)).toEqual([4, 9, 2]);
  });
});

describe('regionItems, groupCounts and willNotStartCount', () => {
  const rows = build([
    node('PAN-1', 1),
    node('PAN-2', 2, { released: false }),
    node('PAN-3', 3, { released: false }),
    node('PAN-4', 4, { parked: true }),
  ]);

  it('puts a header before each non-empty group in pickup order with chip all', () => {
    const items = regionItems(rows, { sort: PICKUP_ORDER, chip: 'all' });
    expect(items.map((i) => (i.kind === 'group' ? `#${i.label}:${i.count}` : i.row.issueId))).toEqual([
      '#Starts next:1', 'PAN-1', '#Not released:2', 'PAN-2', 'PAN-3', '#Held:1', 'PAN-4',
    ]);
  });

  it('lists only the chip rows, without headers, for a chip', () => {
    const items = regionItems(rows, { sort: PICKUP_ORDER, chip: 'notReleased' });
    expect(items.every((i) => i.kind === 'row')).toBe(true);
    expect(items.map((i) => (i.kind === 'row' ? i.row.issueId : ''))).toEqual(['PAN-2', 'PAN-3']);
  });

  it('lists a flat sorted list for any other sort', () => {
    const items = regionItems(rows, { sort: { key: 'id', desc: true }, chip: 'all' });
    expect(items.every((i) => i.kind === 'row')).toBe(true);
    expect(items.map((i) => (i.kind === 'row' ? i.row.issueId : ''))).toEqual(['PAN-4', 'PAN-3', 'PAN-2', 'PAN-1']);
  });

  it('counts rows per group and the rows that will not start', () => {
    expect(groupCounts(rows)).toEqual({ next: 1, queued: 0, waiting: 0, notReleased: 2, needsPlan: 0, held: 1 });
    expect(willNotStartCount(rows)).toBe(2);
  });
});

describe('rows from the server\'s pickup answer (PAN-6396)', () => {
  const waiting = (issueId: string, rank: number, wait: SequenceNode['wait'], place: number) => ({ ...node(issueId, rank), wait, place });
  const rows = build([
    { ...node('PAN-1', 9), place: 1 },
    waiting('PAN-2', 1, { kind: 'blocked-by', blockers: ['PAN-1'] }, 2),
    waiting('PAN-3', 2, { kind: 'zone-busy', zone: 'z', zoneTitle: 'Zone', holder: 'PAN-1' }, 3),
    { ...node('PAN-4', 3), place: 4 },
  ]);

  it('shows the place in pickup order, not the stored rank, and counts only the line', () => {
    expect(rows.filter((r) => r.group === 'next').map((r) => [r.issueId, r.rank, r.status.rest])).toEqual([
      ['PAN-1', 1, ': first in line'], ['PAN-4', 4, ': number 2 in line'],
    ]);
  });

  it('says where the issue that a row waits for stands', () => {
    expect(rows.filter((r) => r.group === 'waiting').map((r) => `${r.status.headline}${r.status.rest}`)).toEqual([
      'Planned, not started: waits for PAN-1 (Planned, not started)', 'Planned, not started: PAN-1 comes first in Zone (Planned, not started)',
    ]);
  });

  it('takes the word of a blocker without a row from the dashboard (PAN-8028)', () => {
    const [row] = build([waiting('PAN-2', 1, { kind: 'blocked-by', blockers: ['PAN-12'] }, 1)], { otherWordOf: (id) => (id === 'PAN-12' ? 'In review' : null) });
    expect(`${row!.status.headline}${row!.status.rest}`).toBe('Planned, not started: waits for PAN-12 (In review)');
  });

  it('splits Waiting by reason, with chip all and with chip waiting', () => {
    const labels = (chip: 'all' | 'waiting') => regionItems(rows, { sort: PICKUP_ORDER, chip }).flatMap((i) => (i.kind === 'group' ? [i.label] : []));
    expect(labels('waiting')).toEqual(['Waiting for another issue', 'Waiting for a code area']);
    expect(labels('all')).toEqual(['Starts next', 'Waiting for another issue', 'Waiting for a code area']);
  });
});

describe('rows with an active order book (PAN-6396)', () => {
  // The server starts the book's items first: A-4 is in line before A-1, and the book's lane holds A-3 back.
  const nodes = [
    { ...node('PAN-1', 1), place: 1, line: 2, wait: null, bookHeld: false },
    { ...node('PAN-3', 3), place: 2, line: null, wait: null, bookHeld: true, verdict: { kind: 'waiting' } },
    { ...node('PAN-4', 4), place: 3, line: 1, wait: null, bookHeld: false },
    { ...node('PAN-5', 5), place: 4, line: null, wait: { kind: 'blocked-by' as const, blockers: ['PAN-3'] } },
  ];
  const rows = build(nodes, { activeBook: { name: 'December', issues: new Set(['PAN-3', 'PAN-4']) } });
  const status = (issueId: string) => { const r = rows.find((entry) => entry.issueId === issueId)!; return `${r.status.headline}${r.status.rest}`; };

  it('numbers Starts next by the server\'s line, the book first', () => {
    expect(rows.filter((r) => r.group === 'next').map((r) => r.issueId)).toEqual(['PAN-4', 'PAN-1']);
    expect(status('PAN-4')).toBe('Planned, not started: first in line');
    expect(status('PAN-1')).toBe('Planned, not started: number 2 in line');
  });

  it('queues an item its book holds back, and says so where another issue waits for it', () => {
    expect(rows.find((r) => r.issueId === 'PAN-3')!.group).toBe('queued');
    expect(status('PAN-5')).toBe('Planned, not started: waits for PAN-3 (Planned, not started)');
  });

  it('shows an epic that only the sequence marks as an epic', () => {
    const [epic] = build([{ ...node('PAN-9', 1, { epic: false, planned: false }), isEpic: true }]);
    expect(epic).toMatchObject({ group: 'held', status: { headline: 'Not started', rest: ': an epic, its child issues are built instead' } });
  });
});
