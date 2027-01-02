/**
 * PAN-6395 WI-7: the pickup context cache, the order-book input and the
 * per-issue constraint loader.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderBook, OrderBookItem } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ build: vi.fn(), loadConfig: vi.fn(), bookView: vi.fn() }));

vi.mock('../lookups.js', () => ({ buildClassifyLookups: mocks.build }));
vi.mock('../../flywheel/order-book-summary.js', () => ({ readActiveOrderBookView: mocks.bookView }));
vi.mock('../../config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config-yaml.js')>()),
  loadConfigSync: mocks.loadConfig,
}));

import type { ClassifyLookups } from '../pickup.js';
import {
  BookNotFoundError,
  _resetPickupInputCachesForTests,
  autonomousPickupHold,
  bookPickupInput,
  buildPickupContext,
  loadPickupContext,
  loadStartSelectionInput,
  pickupConstraintForIssue,
  startableWithoutWaits,
  type BookView,
} from '../pickup-input.js';
import type { OrderIssueState } from '../../orders/types.js';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'pan-6395-input-'));
  roots.push(root);
  return root;
}

function lookups(facts: { started?: string[]; workspace?: string[]; labels?: Record<string, string[]> } = {}): ClassifyLookups & { workspaceIssues: string[] } {
  return {
    labels: (id) => facts.labels?.[id] ?? ['ready', 'released'],
    isPlanned: () => true,
    isInPipeline: (id) => (facts.workspace ?? []).includes(id) || (facts.started ?? []).includes(id),
    isWorkStarted: (id) => (facts.started ?? []).includes(id),
    workspaceIssues: [],
  };
}

beforeEach(() => {
  _resetPickupInputCachesForTests();
  mocks.build.mockReset().mockImplementation(async () => lookups());
  mocks.bookView.mockReset().mockResolvedValue(null);
  mocks.loadConfig.mockReset().mockReturnValue({ config: { roles: { flywheel: { maxAgents: 2 } } } });
});

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('pickup context cache (D-11)', () => {
  it('builds once inside 5 s, again after 5 s, and at once when the sequence file changes', async () => {
    // Only Date: the cache reads real files, and faked I/O-adjacent timers stall them.
    vi.useFakeTimers({ toFake: ['Date'] });
    const root = tempRoot();

    await loadPickupContext(root);
    await loadPickupContext(root);
    expect(mocks.build).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_001);
    await loadPickupContext(root);
    expect(mocks.build).toHaveBeenCalledTimes(2);

    mkdirSync(join(root, '.pan', 'backlog'), { recursive: true });
    writeFileSync(join(root, '.pan', 'backlog', 'sequence.md'), 'not a sequence');
    await loadPickupContext(root);
    expect(mocks.build).toHaveBeenCalledTimes(3);
  });

  it('builds fresh lookups on every buildPickupContext call', async () => {
    const root = tempRoot();
    await buildPickupContext(root);
    await buildPickupContext(root);
    expect(mocks.build).toHaveBeenCalledTimes(2);
  });
});

function writeSequence(root: string, nodes: Array<{ issue: string; zones?: unknown[] }>, zones: unknown[] = [], edges: unknown[] = []): void {
  const doc = {
    version: 2, project: 'test', generatedAt: '2026-12-21T00:00:00Z', model: 'test', pass: 'creation', openCount: nodes.length, zones,
    nodes: nodes.map((entry, i) => ({
      issue: entry.issue, rank: i + 1, size: 'S', importance: 'high', score: 50, condition: 'ok', dependsOn: [],
      zones: entry.zones ?? [], why: 'x', gate: 'auto', planning: 'auto',
    })),
    edges,
  };
  mkdirSync(join(root, '.pan', 'backlog'), { recursive: true });
  writeFileSync(
    join(root, '.pan', 'backlog', 'sequence.md'),
    `# Backlog sequence\n\n<!-- machine-readable; do not hand-edit below this line -->\n\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n`,
  );
}

it('asks for the landing of every issue that blocks another, not of a dismissed one (PAN-8314)', async () => {
  const root = tempRoot();
  const unblocks = (from: string, to: string, extra = {}) => ({ from, to, type: 'unblocks', source: 'operator', confidence: 1, ...extra });
  writeSequence(root, ['PAN-1', 'PAN-2', 'PAN-3'].map((issue) => ({ issue })), [], [
    unblocks('PAN-1', 'PAN-2'), unblocks('PAN-2', 'PAN-3', { dismissed: true }), { ...unblocks('PAN-3', 'PAN-1'), type: 'contains' },
  ]);
  await buildPickupContext(root);
  expect(mocks.build).toHaveBeenCalledWith(root, { nodeIssues: ['PAN-1', 'PAN-2', 'PAN-3'], blockerIssues: ['PAN-1'] });
});

describe('loadStartSelectionInput (PAN-8573)', () => {
  it('reads the order books while the lookups still wait', async () => {
    const root = tempRoot();
    let answer!: (value: ReturnType<typeof lookups>) => void;
    mocks.build.mockReturnValue(new Promise((resolve) => { answer = resolve; }));

    const pending = loadStartSelectionInput(root);
    await vi.waitFor(() => expect(mocks.build).toHaveBeenCalledTimes(1));
    expect(mocks.bookView).toHaveBeenCalledWith(join(root, '.pan'), {});

    answer(lookups());
    await expect(pending).resolves.toMatchObject({ sequence: 'absent', bookId: null, slots: 2 });
  });

  it('rejects with BookNotFoundError for an unknown book', async () => {
    await expect(loadStartSelectionInput(tempRoot(), { bookId: 'no-such-book' })).rejects.toBeInstanceOf(BookNotFoundError);
    expect(mocks.bookView).toHaveBeenCalledWith(expect.any(String), { bookId: 'no-such-book' });
  });
});

describe('startableWithoutWaits', () => {
  it('keeps only the first of two zone-mates and every item without a sequence', async () => {
    const root = tempRoot();
    expect(await startableWithoutWaits(['PAN-1', 'PAN-2'], root)).toEqual(['PAN-1', 'PAN-2']);

    _resetPickupInputCachesForTests();
    const inZone = [{ zone: 'z', source: 'operator', confidence: 1 }];
    writeSequence(root, [{ issue: 'PAN-1', zones: inZone }, { issue: 'PAN-2', zones: inZone }, { issue: 'PAN-3' }], [
      { id: 'z', title: 'Zone Z', paths: ['src/z/**'], source: 'operator' },
    ]);
    expect(await startableWithoutWaits(['PAN-1', 'PAN-2', 'PAN-3'], root)).toEqual(['PAN-1', 'PAN-3']);
  });
});

describe('pickupConstraintForIssue', () => {
  it('returns null for an absent and for an unparseable sequence', async () => {
    const root = tempRoot();
    expect(await pickupConstraintForIssue('PAN-1', root)).toBeNull();
    mkdirSync(join(root, '.pan', 'backlog'), { recursive: true });
    writeFileSync(join(root, '.pan', 'backlog', 'sequence.md'), 'not a sequence');
    expect(await pickupConstraintForIssue('PAN-1', root)).toBeNull();
  });
});

const at = '2026-12-21T09:00:00.000Z';

function item(issue: string, overrides: Partial<OrderBookItem> = {}): OrderBookItem {
  return { issue, lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...overrides };
}

function view(items: OrderBookItem[], laneAConcurrency = 2): BookView {
  const book = {
    id: 'book', name: 'Book', status: 'running', settings: { laneAConcurrency, posture: 'open' },
    items, createdAt: at, updatedAt: at,
  } as unknown as OrderBook;
  return {
    book,
    progress: {
      bookId: 'book', total: items.length, landed: 0, drained: false,
      items: items.map((entry) => ({ issue: entry.issue, lane: entry.lane, order: entry.order, closed: false, parked: false, terminal: false })),
    },
    prerequisiteTerminal: new Map(),
  };
}

function states(rows: Array<[string, Partial<OrderIssueState>]>): Map<string, OrderIssueState> {
  return new Map(rows.map(([issue, state]) => [issue, { issue, open: true, parked: false, ...state }]));
}

const EMPTY = { nodes: [], edges: [], zones: [] };

describe('bookPickupInput (D-8)', () => {
  it('drops parked, closed, unknown and work-started items and keeps a planning-only one', () => {
    const input = bookPickupInput(
      view([item('P-1', { order: 1 }), item('P-2', { order: 2 }), item('P-3', { order: 3 }), item('P-4', { order: 4 }), item('P-5', { order: 5 })]),
      EMPTY,
      lookups({ started: ['P-4'], workspace: ['P-5'] }),
      states([['P-1', { parked: true }], ['P-2', { open: false }], ['P-4', {}], ['P-5', {}]]),
    );
    expect(input.items).toEqual(['P-5']);
  });

  it('orders Lane A before Lane B', () => {
    const input = bookPickupInput(
      view([item('B-1', { lane: 'B', order: 1 }), item('A-2', { order: 2 }), item('A-1', { order: 1 })]),
      EMPTY,
      lookups(),
      states([['B-1', {}], ['A-1', {}], ['A-2', {}]]),
    );
    expect(input.items).toEqual(['A-1', 'A-2', 'B-1']);
  });

  it('refuses a second Lane A item while one is in flight, and counts items started this round', () => {
    const input = bookPickupInput(
      view([item('A-1', { order: 1 }), item('A-2', { order: 2 }), item('A-3', { order: 3 })], 1),
      EMPTY,
      lookups({ started: ['A-1'] }),
      states([['A-1', {}], ['A-2', {}], ['A-3', {}]]),
    );
    expect(input.allows('A-2', [])).toBe(false);

    const free = bookPickupInput(
      view([item('A-2', { order: 2 }), item('A-3', { order: 3 })], 1),
      EMPTY,
      lookups(),
      states([['A-2', {}], ['A-3', {}]]),
    );
    expect(free.allows('A-2', [])).toBe(true);
    expect(free.allows('A-3', ['A-2'])).toBe(false);
  });

  it('lets one Lane B item start per round', () => {
    const input = bookPickupInput(
      view([item('B-1', { lane: 'B', order: 1 }), item('B-2', { lane: 'B', order: 2 })]),
      EMPTY,
      lookups(),
      states([['B-1', {}], ['B-2', {}]]),
    );
    expect(input.allows('B-1', [])).toBe(true);
    expect(input.allows('B-2', ['B-1'])).toBe(false);
  });

  it('takes lane occupancy from the given in-flight set when there is one', () => {
    const input = bookPickupInput(
      view([item('A-1', { order: 1 }), item('A-2', { order: 2 })], 1),
      EMPTY,
      lookups(),
      states([['A-1', {}], ['A-2', {}]]),
      new Set(['A-1']),
    );
    expect(input.allows('A-2', [])).toBe(false);
  });
});

describe('autonomousPickupHold (PAN-6965)', () => {
  function writeSequence(root: string, node: Record<string, unknown>): void {
    mkdirSync(join(root, '.pan', 'backlog'), { recursive: true });
    const doc = {
      version: 1, project: 'test', generatedAt: '2026-12-20T00:00:00Z', model: 'test', pass: 'creation', openCount: 1,
      nodes: [{ issue: 'PAN-1', rank: 1, size: 'S', importance: 'high', score: 50, condition: 'ok', dependsOn: [], why: 'x', gate: 'auto', planning: 'auto', ...node }],
      edges: [],
    };
    writeFileSync(join(root, '.pan', 'backlog', 'sequence.md'),
      `# Backlog sequence\n\n<!-- machine-readable; do not hand-edit below this line -->\n\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\`\n`);
  }

  it('holds nothing for an unstarted issue with a free slot, ranked or not', async () => {
    const root = tempRoot();
    await expect(autonomousPickupHold('PAN-1', root)).resolves.toBeNull();
    writeSequence(root, {});
    await expect(autonomousPickupHold('pan-1', root)).resolves.toBeNull();
  });

  it('holds an issue vetoed only in the sequence, with no vetoed label', async () => {
    const root = tempRoot();
    // `sequence.md` stores a veto as the legacy `blocked`.
    writeSequence(root, { gate: 'blocked' });
    await expect(autonomousPickupHold('PAN-1', root)).resolves.toBe('PAN-1 is vetoed in the backlog sequence');
  });

  it('holds when the sequence cannot be parsed', async () => {
    const root = tempRoot();
    mkdirSync(join(root, '.pan', 'backlog'), { recursive: true });
    writeFileSync(join(root, '.pan', 'backlog', 'sequence.md'), 'not a sequence');
    await expect(autonomousPickupHold('PAN-1', root)).resolves.toContain('cannot be read');
  });

  it('holds an issue whose work already started', async () => {
    mocks.build.mockImplementation(async () => lookups({ started: ['PAN-1'] }));
    await expect(autonomousPickupHold('PAN-1', tempRoot())).resolves.toBe('work on PAN-1 has already started');
  });

  it('holds at the agent cap, and when the cap cannot be read', async () => {
    mocks.build.mockImplementation(async () => ({ ...lookups({ started: ['PAN-8', 'PAN-9'] }), workspaceIssues: ['PAN-8', 'PAN-9'] }));
    const root = tempRoot();
    await expect(autonomousPickupHold('PAN-1', root)).resolves.toBe('every agent slot is in use (2 of 2)');
    mocks.loadConfig.mockReturnValue({ config: { roles: { flywheel: { maxAgents: 3 } } } });
    await expect(autonomousPickupHold('PAN-1', root)).resolves.toBeNull();
    mocks.loadConfig.mockImplementation(() => { throw new Error('bad config'); });
    await expect(autonomousPickupHold('PAN-1', root)).resolves.toContain('maxAgents');
  });
});
